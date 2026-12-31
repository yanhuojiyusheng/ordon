import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ProjectBusyError, withPathLock, withStateLock } from "../project/lock.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { legacyLogFile, type OrdonPaths } from "../project/paths.js";
import { isRole, type Role } from "../team/types.js";
import {
	mergeDismissedFindings,
	normalizeDismissedFindingsLenient,
	normalizeFindingRef,
	normalizeTaskTitle,
	toTaskContract,
	type DismissedFinding,
	type TaskContract,
} from "./brief.js";
import { readRegularFileDetailedSync, readRegularFileSync } from "./safe-read-file.js";
import { normalizeDeliverableVerdict, type DeliverableVerdict } from "./deliverable.js";
import { clipText, redactCommandSecrets } from "./report.js";
import { normalizeTaskDependenciesLenient, type TaskDependency } from "./task-deps.js";
import { readTaskLedger, redactTaskBriefText } from "./task-store.js";
import type { TaskLifecycleState } from "./inject.js";
import { normalizeStoredPlan, type TaskPlanSnapshot } from "./task-plan.js";

/** Maximum closed/stopped task history records retained on disk before compaction trims older unpinned entries. */
export const MAX_TASK_HISTORY = 5_000;
/** Line-count ceiling that triggers compaction back down to `MAX_TASK_HISTORY` (plus protected active-parent chains). */
export const TASK_HISTORY_COMPACT_THRESHOLD = 5_500;
const MAX_TASK_TEXT = 2_000;
const MAX_SUMMARY_TEXT = 1_500;
/* Synchronous retry budget while the lock is busy: 5ms interval, at most 500ms in total (defaults, overridable by injection). */
const LOCK_RETRY_BUDGET_MS = 500;
const LOCK_RETRY_INTERVAL_MS = 5;
/* History writes only take their own short lock and never contend with the main `state.sqlite` used by the roster and task ledger. */
const HISTORY_LOCK_FILE = "task-history.sqlite";
const PENDING_MERGE_LOCK_FILE = "pending-worktree-merges.sqlite";
/* Lower bound for the retry interval: `Atomics.wait(..., 0)` spins and burns CPU on the lock. */
const MIN_RETRY_INTERVAL_MS = 1;

export type TaskHistoryOutcome = "done" | "cancelled" | "stopped";

/* Closed or stopped historic task records (persisted to `.pi/ordon/task-history.jsonl`). */
export interface TaskHistoryRecord {
	version: 1;
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	targetRole?: Role;
	targetGeneration?: number;
	department: string;
	/** Department of the assigner at dispatch time; absent on legacy records (never infer from `department`, which is the target's department). */
	assignerDepartment?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	reviewOf?: string;
	followUpOf?: string;
	findingRef?: string;
	independent?: boolean;
	/** Read-only analysis task marker preserved so archived external sources keep the `pass` default guard. */
	readOnly?: boolean;
	dismissedFindings?: DismissedFinding[];
	dependsOn?: TaskDependency[];
	mergedAt?: number;
	droppedUnmergedAt?: number;
	text: string;
	/** Verbatim task goal persisted separately from rendered display text. */
	goal?: string;
	/** Structured optional contract fields persisted separately from rendered display text. */
	contract?: TaskContract;
	outcome: TaskHistoryOutcome;
	createdAt: number;
	/** Epoch ms when all `dependsOn` gates became satisfied (exact boundary between upstream wait and queue wait). */
	dependenciesSatisfiedAt?: number;
	startedAt?: number;
	deliveredAt?: number;
	reviewStartedAt?: number;
	reviewFinishedAt?: number;
	acceptedAt?: number;
	finishedAt: number;
	durationMs: number;
	closedBy: string;
	closedByLabel: string;
	worktreeBranch?: string;
	reportPath?: string;
	deliverableVersion?: number;
	deliverablePath?: string;
	/** Explicit structured verdict (`"pass"` | `"fail"`) from `deliver({ verdict })`, kept so conditional edges on a closed task route like a live one. */
	deliverableVerdict?: DeliverableVerdict;
	reworkCount?: number;
	/** Aggregated verification stats captured before the task closed and its ledger was cleared. */
	totalVerifyRuns?: number;
	totalVerifyDurationMs?: number;
	duplicateVerifyRuns?: number;
	duplicateVerifyDurationMs?: number;
	touchedFiles?: string[];
	plan?: TaskPlanSnapshot;
	/** Objective count of unfinished plan steps automatically closed to `done` when this task settled as `outcome: "done"`. */
	planAutoClosedSteps?: number;
	summary?: string;
}

/* Snapshot of tasks still in flight or awaiting review (assembled from `tasks.json` plus runtime state, readable across restarts). */
export interface InFlightTaskRecord {
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	department: string;
	/** Department of the assigner at dispatch time; separate from the target's `department` used for ownership display. */
	assignerDepartment?: string;
	state: TaskLifecycleState;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	reviewOf?: string;
	followUpOf?: string;
	findingRef?: string;
	independent?: boolean;
	dismissedFindings?: DismissedFinding[];
	dependsOn?: TaskDependency[];
	mergedAt?: number;
	droppedUnmergedAt?: number;
	text: string;
	createdAt: number;
	/** Epoch ms when all `dependsOn` gates became satisfied (exact boundary between upstream wait and queue wait). */
	dependenciesSatisfiedAt?: number;
	startedAt?: number;
	deliveredAt?: number;
	worktreeBranch?: string;
	reportPath?: string;
	deliverableVersion?: number;
	deliverablePath?: string;
	reportedDone?: boolean;
	lastReportText?: string;
	plan?: TaskPlanSnapshot;
	/** Pool name when dispatched to a homogeneous `MemberPool`. */
	poolName?: string;
	/** True when this task is currently waiting in a pool's FIFO queue for an idle member. */
	waitingPool?: boolean;
	/** True when this task is waiting on an unmet upstream dependency. */
	waitingDependency?: boolean;
	/** Owning v3 workflow ID when this task is a workflow step. */
	workflowId?: string;
}

/* Synchronous sleep on the main thread (Node allows `Atomics.wait` on a SharedArrayBuffer). */
const retrySleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
	Atomics.wait(retrySleepCell, 0, 0, ms);
}

/* Clips a history entry to budget before persisting: trim first, then hand it to the surrogate-safe `clipText` (never over budget, never split an emoji). */
function clipHistory(value: string, maxChars: number): string {
	return clipText(value.trim(), maxChars);
}

function isValidOutcome(value: unknown): value is TaskHistoryOutcome {
	return value === "done" || value === "cancelled" || value === "stopped";
}

function verificationStatsFields(
	totalVerifyRuns: unknown,
	totalVerifyDurationMs: unknown,
	duplicateVerifyRuns: unknown,
	duplicateVerifyDurationMs: unknown,
): Pick<TaskHistoryRecord, "totalVerifyRuns" | "totalVerifyDurationMs" | "duplicateVerifyRuns" | "duplicateVerifyDurationMs"> {
	const isNonNegative = (value: unknown): value is number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0;
	return {
		...(isNonNegative(totalVerifyRuns) ? { totalVerifyRuns: Math.floor(totalVerifyRuns) } : {}),
		...(isNonNegative(totalVerifyDurationMs) ? { totalVerifyDurationMs: Math.floor(totalVerifyDurationMs) } : {}),
		...(isNonNegative(duplicateVerifyRuns) ? { duplicateVerifyRuns: Math.floor(duplicateVerifyRuns) } : {}),
		...(isNonNegative(duplicateVerifyDurationMs)
			? { duplicateVerifyDurationMs: Math.floor(duplicateVerifyDurationMs) }
			: {}),
	};
}

/**
 * Parse-cache entry for one history file: identity+version fingerprint plus the parsed records.
 *
 * `/ordon cost` (via `runtime.taskHistory()`) calls this on every refresh; the original implementation re-read and re-parsed
 * the whole ~1.2MB file each time. The fingerprint is `ino + mtimeMs + ctimeMs + size`, so an append (size), an in-place
 * rewrite of the same inode (mtime/ctime) and an atomic replacement/compaction (inode) all invalidate the entry; an external
 * test or editor rewriting the file is visible on the very next read.
 */
interface HistoryFileCache {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	key: string;
	/** The file's byte count when cached, used for resident-byte accounting. */
	bytes: number;
	/** Byte offset after the last `\n` already parsed into `records`/`byId` (`-1` when the file lacked a trailing `\n`). */
	committedOffset: number;
	records: TaskHistoryRecord[];
	byId: Map<string, TaskHistoryRecord>;
}

const EMPTY_HISTORY_FILE_ENTRY: HistoryFileCache = {
	ino: -1,
	size: 0,
	mtimeMs: 0,
	ctimeMs: 0,
	key: "",
	bytes: 0,
	committedOffset: 0,
	records: [],
	byId: new Map(),
};

/** Keyed by absolute path: different teams/custom paths stay independent, and switching paths cannot get crossed. */
const historyFileCache = new Map<string, HistoryFileCache>();
/** Memoized merged `byId` map when both legacy (`<team>/task-history.jsonl`) and current (`logs/task-history.jsonl`) files are non-empty. */
const mergedHistoryMapCache = new WeakMap<HistoryFileCache, WeakMap<HistoryFileCache, Map<string, TaskHistoryRecord>>>();
const HISTORY_FILE_CACHE_MAX_ENTRIES = 16;
/** Resident-byte ceiling: a few teams holding their legacy+current history fit comfortably. */
const HISTORY_FILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
let historyFileCacheBytes = 0;

/** Cumulative cache counters (available for alerts and test assertions). */
const historyCacheCounters = { hits: 0, misses: 0 };

/** Snapshot of the cumulative history parse-cache counters. */
export function taskHistoryCacheStats(): { hits: number; misses: number } {
	return { ...historyCacheCounters };
}

/** File fingerprint: `ino:mtimeMs:ctimeMs:size`; a failing stat returns `undefined` (same as "cannot read"). */
function historyFingerprint(filePath: string): { key: string; size: number } | undefined {
	try {
		const stat = statSync(filePath);
		return { key: `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`, size: stat.size };
	} catch {
		return undefined;
	}
}

function forgetHistoryFile(filePath: string): void {
	const entry = historyFileCache.get(filePath);
	if (!entry) return;
	historyFileCache.delete(filePath);
	historyFileCacheBytes -= entry.bytes;
}

function rememberHistoryFile(filePath: string, entry: HistoryFileCache): void {
	forgetHistoryFile(filePath);
	historyFileCache.set(filePath, entry);
	historyFileCacheBytes += entry.bytes;
	while (historyFileCache.size > HISTORY_FILE_CACHE_MAX_ENTRIES || historyFileCacheBytes > HISTORY_FILE_CACHE_MAX_BYTES) {
		const oldest = historyFileCache.keys().next();
		if (oldest.done) break;
		forgetHistoryFile(oldest.value);
	}
}

/** Copy the flat records out of the cache entry: callers never receive the cached objects themselves, so mutations cannot dirty a later hit. */
function cloneHistoryRecords(records: readonly TaskHistoryRecord[]): TaskHistoryRecord[] {
	const out: TaskHistoryRecord[] = [];
	for (const r of records) out.push({ ...r });
	return out;
}

function parseHistoryText(raw: string): TaskHistoryRecord[] {
	const out: TaskHistoryRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const parsed = parseHistoryLine(line);
		if (parsed) out.push(parsed);
	}
	return out;
}

function parseHistoryLine(line: string): TaskHistoryRecord | undefined {
 // A leading BOM (left by whoever edited the file) makes that whole line fail to parse: rendering, compaction and parent-chain walks all silently treat it as absent.
 // Only that single leading BOM character is stripped; the payload and every other line stay byte-identical.
	const text = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
	if (!text.trim()) return undefined;
	try {
		const raw = JSON.parse(text) as Partial<TaskHistoryRecord>;
		if (!raw || typeof raw !== "object") return undefined;
		if (
			typeof raw.taskId !== "string" ||
			typeof raw.assigner !== "string" ||
			typeof raw.target !== "string" ||
			!isValidOutcome(raw.outcome) ||
			typeof raw.createdAt !== "number" ||
			typeof raw.finishedAt !== "number"
		) {
			return undefined;
		}
		// Identity/match fields are normalized to their trimmed form (legacy padded rows would otherwise miss
		// trimmed lookups such as `patchTaskHistoryWorktreeStatus`); labels keep their display text, falling back
		// to the trimmed identity value when blank.
		const taskId = raw.taskId.trim();
		const assigner = raw.assigner.trim();
		const target = raw.target.trim();
		return {
			version: 1,
			taskId,
			assigner,
			assignerLabel: typeof raw.assignerLabel === "string" && raw.assignerLabel.trim() ? raw.assignerLabel : assigner,
			target,
			targetLabel: typeof raw.targetLabel === "string" && raw.targetLabel.trim() ? raw.targetLabel : target,
			...(isRole(raw.targetRole) ? { targetRole: raw.targetRole } : {}),
			...(typeof raw.targetGeneration === "number" && Number.isFinite(raw.targetGeneration) && raw.targetGeneration >= 1
				? { targetGeneration: Math.floor(raw.targetGeneration) }
				: {}),
			department: typeof raw.department === "string" ? raw.department.trim() : "",
			...(typeof raw.assignerDepartment === "string" && raw.assignerDepartment.trim()
				? { assignerDepartment: raw.assignerDepartment.trim() }
				: {}),
			...(normalizeTaskTitle(raw.title) ? { title: normalizeTaskTitle(raw.title) } : {}),
			...(typeof raw.parentTaskId === "string" && raw.parentTaskId.trim() ? { parentTaskId: raw.parentTaskId.trim() } : {}),
			...(typeof raw.rootTaskId === "string" && raw.rootTaskId.trim() ? { rootTaskId: raw.rootTaskId.trim() } : {}),
			...(typeof raw.reviewOf === "string" && raw.reviewOf.trim() ? { reviewOf: raw.reviewOf.trim() } : {}),
			...(typeof raw.followUpOf === "string" && raw.followUpOf.trim() ? { followUpOf: raw.followUpOf.trim() } : {}),
			...(normalizeFindingRef(raw.findingRef) ? { findingRef: normalizeFindingRef(raw.findingRef) } : {}),
			...(raw.independent === true ? { independent: true } : {}),
			...(raw.readOnly === true ? { readOnly: true } : {}),
			...(normalizeDismissedFindingsLenient(raw.dismissedFindings)
				? { dismissedFindings: normalizeDismissedFindingsLenient(raw.dismissedFindings) }
				: {}),
			...(normalizeTaskDependenciesLenient(raw.dependsOn) ? { dependsOn: normalizeTaskDependenciesLenient(raw.dependsOn) } : {}),
			...(typeof raw.mergedAt === "number" && Number.isFinite(raw.mergedAt) && raw.mergedAt > 0
				? { mergedAt: Math.floor(raw.mergedAt) }
				: {}),
			...(typeof raw.droppedUnmergedAt === "number" && Number.isFinite(raw.droppedUnmergedAt) && raw.droppedUnmergedAt > 0
				? { droppedUnmergedAt: Math.floor(raw.droppedUnmergedAt) }
				: {}),
			text: typeof raw.text === "string" ? raw.text : "",
			...(typeof raw.goal === "string" && raw.goal.trim() ? { goal: raw.goal.trim() } : {}),
			...(toTaskContract(raw.contract) ? { contract: toTaskContract(raw.contract) } : {}),
			outcome: raw.outcome,
			createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : raw.finishedAt,
			...(typeof raw.dependenciesSatisfiedAt === "number" &&
			Number.isFinite(raw.dependenciesSatisfiedAt) &&
			raw.dependenciesSatisfiedAt > 0
				? { dependenciesSatisfiedAt: Math.floor(raw.dependenciesSatisfiedAt) }
				: {}),
			...(typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) && raw.startedAt > 0
				? { startedAt: Math.floor(raw.startedAt) }
				: {}),
			...(typeof raw.deliveredAt === "number" && Number.isFinite(raw.deliveredAt) && raw.deliveredAt > 0
				? { deliveredAt: Math.floor(raw.deliveredAt) }
				: {}),
			...(typeof raw.reviewStartedAt === "number" && Number.isFinite(raw.reviewStartedAt) && raw.reviewStartedAt > 0
				? { reviewStartedAt: Math.floor(raw.reviewStartedAt) }
				: {}),
			...(typeof raw.reviewFinishedAt === "number" && Number.isFinite(raw.reviewFinishedAt) && raw.reviewFinishedAt > 0
				? { reviewFinishedAt: Math.floor(raw.reviewFinishedAt) }
				: {}),
			...(typeof raw.acceptedAt === "number" && Number.isFinite(raw.acceptedAt) && raw.acceptedAt > 0
				? { acceptedAt: Math.floor(raw.acceptedAt) }
				: {}),
			finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : raw.createdAt,
			durationMs:
				typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
					? raw.durationMs
					: Math.max(0, raw.finishedAt - raw.createdAt),
			closedBy: typeof raw.closedBy === "string" && raw.closedBy ? raw.closedBy : assigner,
			closedByLabel:
				typeof raw.closedByLabel === "string" && raw.closedByLabel
					? raw.closedByLabel
					: typeof raw.closedBy === "string" && raw.closedBy
						? raw.closedBy
						: assigner,
			...(typeof raw.worktreeBranch === "string" && raw.worktreeBranch ? { worktreeBranch: raw.worktreeBranch } : {}),
			...(typeof raw.reportPath === "string" && raw.reportPath ? { reportPath: raw.reportPath } : {}),
			...(typeof raw.deliverableVersion === "number" && Number.isFinite(raw.deliverableVersion) && raw.deliverableVersion >= 1
				? { deliverableVersion: Math.floor(raw.deliverableVersion) }
				: {}),
			...(typeof raw.deliverablePath === "string" && raw.deliverablePath ? { deliverablePath: raw.deliverablePath } : {}),
			...(normalizeDeliverableVerdict(raw.deliverableVerdict)
				? { deliverableVerdict: normalizeDeliverableVerdict(raw.deliverableVerdict) }
				: {}),
			...(typeof raw.reworkCount === "number" && Number.isFinite(raw.reworkCount) && raw.reworkCount >= 0
				? { reworkCount: Math.floor(raw.reworkCount) }
				: {}),
			...verificationStatsFields(
				raw.totalVerifyRuns,
				raw.totalVerifyDurationMs,
				raw.duplicateVerifyRuns,
				raw.duplicateVerifyDurationMs,
			),
			...(Array.isArray(raw.touchedFiles)
				? (() => {
						const cleaned = raw.touchedFiles
							.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
							.map((item) => item.trim())
							.slice(0, 32);
						return cleaned.length > 0 ? { touchedFiles: cleaned } : {};
					})()
				: {}),
			...(normalizeStoredPlan(raw.plan) ? { plan: normalizeStoredPlan(raw.plan) } : {}),
			...(typeof raw.planAutoClosedSteps === "number" &&
			Number.isFinite(raw.planAutoClosedSteps) &&
			raw.planAutoClosedSteps > 0
				? { planAutoClosedSteps: Math.floor(raw.planAutoClosedSteps) }
				: {}),
			...(typeof raw.summary === "string" && raw.summary ? { summary: raw.summary } : {}),
		};
	} catch {
		return undefined;
	}
}

export interface AppendTaskHistoryOptions {
 /* Total retry budget while the lock is busy (ms), default `LOCK_RETRY_BUDGET_MS`; tests may lower it to cut wall time. */
	retryBudgetMs?: number;
 /* Synchronous sleep before each retry, in ms, default `LOCK_RETRY_INTERVAL_MS`. */
	retryIntervalMs?: number;
 /* Warning callback used once retries are exhausted; falls back to `console.warn` when omitted (never silent). */
	onUnpersisted?: (message: string) => void;
 /* Optional retention cap override (defaults to `MAX_TASK_HISTORY`). */
	maxEntries?: number;
 /* Optional compaction line-count trigger override (defaults to `TASK_HISTORY_COMPACT_THRESHOLD`). */
	compactThreshold?: number;
}

function warnUnpersisted(options: AppendTaskHistoryOptions, message: string): void {
	if (options.onUnpersisted) {
		try {
			options.onUnpersisted(message);
		} catch {
   // A failing warning callback must not block the closeout.
		}
		return;
	}
	console.warn(`[ordon] ${message}`);
}

/* Compresses a non-lock I/O error into one discriminable reason (code / errno / errcode / message). */
function describeError(error: unknown): string {
	const parts: string[] = [];
	if (error && typeof error === "object") {
		const fields = error as { code?: unknown; errno?: unknown; errcode?: unknown; message?: unknown };
		for (const key of ["code", "errno", "errcode"] as const) {
			const value = fields[key];
			if (value !== undefined && value !== null) parts.push(`${key}=${String(value)}`);
		}
		if (typeof fields.message === "string" && fields.message) parts.push(fields.message);
	}
	return parts.length ? parts.join(", ") : String(error);
}

/**
 * Appends one closed/stopped task record to the active team's `.pi/ordon/teams/<name>/logs/task-history.jsonl`.
 *
 * "Append one line + threshold compaction" both happen inside the same lock (`paths.locks/task-history.sqlite`, guarding task history only
 * and never contending with the main `state.sqlite`, so history writes add no synchronous delay to the roster/ledger main chain): another process's
 * append either runs before the compaction or after the rename and is never overwritten by read-all -> write tmp -> rename (the old code renamed
 * outside the lock, so appends inside that window landed on the replaced old inode and were lost forever).
 *
 * While the lock is busy (another process holds the history lock) we retry synchronously for a bounded time with a 1ms floor (`Atomics.wait(..., 0)` would spin);
 * when retries run out we warn explicitly and drop this write. Non-lock I/O errors (EACCES/ENOSPC...) warn first and then rethrow unchanged.
 * Neither path blocks the closeout nor introduces bypass state.
 */
/** Apply the task-history normalization and M13 redaction to a history record without writing it. */
export function normalizeTaskHistoryRecord(record: TaskHistoryRecord): TaskHistoryRecord {
	const summary = record.summary ? clipHistory(redactCommandSecrets(record.summary), MAX_SUMMARY_TEXT) : undefined;
	const normTitle = normalizeTaskTitle(record.title ? redactCommandSecrets(record.title) : undefined);
	const taskId = record.taskId.trim();
	const assigner = record.assigner.trim();
	const target = record.target.trim();
	const department = record.department.trim();
	const parentTaskId = record.parentTaskId?.trim() || undefined;
	const rootTaskId = record.rootTaskId?.trim() || undefined;
	const reviewOf = record.reviewOf?.trim() || undefined;
	const followUpOf = record.followUpOf?.trim() || undefined;
	const findingRef = normalizeFindingRef(record.findingRef ? redactCommandSecrets(record.findingRef) : undefined);
	const dismissedFindings = normalizeDismissedFindingsLenient(
		record.dismissedFindings?.map((f) => ({
			ref: redactCommandSecrets(f.ref),
			reason: redactCommandSecrets(f.reason),
			...(f.at !== undefined ? { at: f.at } : {}),
		})),
	);
	const rawNormPlan = normalizeStoredPlan(record.plan);
	const normPlan: TaskPlanSnapshot | undefined = rawNormPlan
		? {
				...(rawNormPlan.note ? { note: redactCommandSecrets(rawNormPlan.note) } : {}),
				steps: rawNormPlan.steps.map((step) => ({
					title: redactCommandSecrets(step.title),
					status: step.status,
				})),
				updatedAt: rawNormPlan.updatedAt,
				revision: rawNormPlan.revision,
			}
		: undefined;
	const touchedFiles = Array.isArray(record.touchedFiles)
		? [...new Set(
				record.touchedFiles
					.filter((item): item is string => typeof item === "string")
					.map((item) => redactCommandSecrets(item).trim().replace(/\\/g, "/"))
					.filter(Boolean),
			)].slice(0, 32)
		: undefined;
	const normGoal = typeof record.goal === "string" && record.goal.trim() ? clipHistory(redactCommandSecrets(record.goal.trim()), MAX_TASK_TEXT) : undefined;
	const rawContract = toTaskContract(record.contract);
	const normContract = rawContract ? redactTaskBriefText(rawContract) : undefined;
	const normalized: TaskHistoryRecord = {
		version: 1,
		taskId,
		assigner,
		assignerLabel: record.assignerLabel?.trim() ? record.assignerLabel : assigner,
		target,
		targetLabel: record.targetLabel?.trim() ? record.targetLabel : target,
		...(isRole(record.targetRole) ? { targetRole: record.targetRole } : {}),
		...(typeof record.targetGeneration === "number" && Number.isFinite(record.targetGeneration) && record.targetGeneration >= 1
			? { targetGeneration: Math.floor(record.targetGeneration) }
			: {}),
		department,
		...(typeof record.assignerDepartment === "string" && record.assignerDepartment.trim()
			? { assignerDepartment: record.assignerDepartment.trim() }
			: {}),
		...(normTitle ? { title: normTitle } : {}),
		...(parentTaskId ? { parentTaskId } : {}),
		...(rootTaskId ? { rootTaskId } : {}),
		...(reviewOf ? { reviewOf } : {}),
		...(followUpOf ? { followUpOf } : {}),
		...(findingRef ? { findingRef } : {}),
		...(record.independent === true ? { independent: true } : {}),
		...(record.readOnly === true ? { readOnly: true } : {}),
		...(dismissedFindings ? { dismissedFindings } : {}),
		...(normalizeTaskDependenciesLenient(record.dependsOn) ? { dependsOn: normalizeTaskDependenciesLenient(record.dependsOn) } : {}),
		...(typeof record.mergedAt === "number" && Number.isFinite(record.mergedAt) && record.mergedAt > 0
			? { mergedAt: Math.floor(record.mergedAt) }
			: {}),
		...(typeof record.droppedUnmergedAt === "number" && Number.isFinite(record.droppedUnmergedAt) && record.droppedUnmergedAt > 0
			? { droppedUnmergedAt: Math.floor(record.droppedUnmergedAt) }
			: {}),
		text: clipHistory(redactCommandSecrets(record.text), MAX_TASK_TEXT),
		...(normGoal ? { goal: normGoal } : {}),
		...(normContract ? { contract: normContract } : {}),
		outcome: record.outcome,
		createdAt: record.createdAt,
		...(typeof record.dependenciesSatisfiedAt === "number" &&
		Number.isFinite(record.dependenciesSatisfiedAt) &&
		record.dependenciesSatisfiedAt > 0
			? { dependenciesSatisfiedAt: Math.floor(record.dependenciesSatisfiedAt) }
			: {}),
		...(typeof record.startedAt === "number" && Number.isFinite(record.startedAt) && record.startedAt > 0
			? { startedAt: Math.floor(record.startedAt) }
			: {}),
		...(typeof record.deliveredAt === "number" && Number.isFinite(record.deliveredAt) && record.deliveredAt > 0
			? { deliveredAt: Math.floor(record.deliveredAt) }
			: {}),
		...(typeof record.reviewStartedAt === "number" && Number.isFinite(record.reviewStartedAt) && record.reviewStartedAt > 0
			? { reviewStartedAt: Math.floor(record.reviewStartedAt) }
			: {}),
		...(typeof record.reviewFinishedAt === "number" && Number.isFinite(record.reviewFinishedAt) && record.reviewFinishedAt > 0
			? { reviewFinishedAt: Math.floor(record.reviewFinishedAt) }
			: {}),
		...(typeof record.acceptedAt === "number" && Number.isFinite(record.acceptedAt) && record.acceptedAt > 0
			? { acceptedAt: Math.floor(record.acceptedAt) }
			: {}),
		finishedAt: record.finishedAt,
		durationMs: Math.max(0, record.durationMs),
		closedBy: record.closedBy,
		closedByLabel: record.closedByLabel || record.closedBy,
		...(record.worktreeBranch ? { worktreeBranch: record.worktreeBranch } : {}),
		...(record.reportPath ? { reportPath: record.reportPath } : {}),
		...(typeof record.deliverableVersion === "number" && Number.isFinite(record.deliverableVersion) && record.deliverableVersion >= 1
			? { deliverableVersion: Math.floor(record.deliverableVersion) }
			: {}),
		...(record.deliverablePath ? { deliverablePath: record.deliverablePath } : {}),
		...(normalizeDeliverableVerdict(record.deliverableVerdict)
			? { deliverableVerdict: normalizeDeliverableVerdict(record.deliverableVerdict) }
			: {}),
		...(typeof record.reworkCount === "number" && Number.isFinite(record.reworkCount) && record.reworkCount >= 0
			? { reworkCount: Math.floor(record.reworkCount) }
			: {}),
		...verificationStatsFields(
			record.totalVerifyRuns,
			record.totalVerifyDurationMs,
			record.duplicateVerifyRuns,
			record.duplicateVerifyDurationMs,
		),
		...(touchedFiles && touchedFiles.length > 0 ? { touchedFiles } : {}),
		...(normPlan ? { plan: normPlan } : {}),
		...(typeof record.planAutoClosedSteps === "number" &&
		Number.isFinite(record.planAutoClosedSteps) &&
		record.planAutoClosedSteps > 0
			? { planAutoClosedSteps: Math.floor(record.planAutoClosedSteps) }
			: {}),
		...(summary ? { summary } : {}),
	};
	return normalized;
}

/** Append a history row; returns false when the history lock stayed busy through the retry budget (the row was not persisted). */
export function appendTaskHistory(
	paths: OrdonPaths,
	record: TaskHistoryRecord,
	options: AppendTaskHistoryOptions = {},
): boolean {
	const normalized = normalizeTaskHistoryRecord(record);
	const line = `${JSON.stringify(normalized)}\n`;
	const budgetMs = Math.max(0, options.retryBudgetMs ?? LOCK_RETRY_BUDGET_MS);
	const intervalMs = Math.max(MIN_RETRY_INTERVAL_MS, options.retryIntervalMs ?? LOCK_RETRY_INTERVAL_MS);
	const deadline = Date.now() + budgetMs;

	let busy: ProjectBusyError | undefined;
	for (;;) {
		try {
			// An outer independent spin loop already exists (budgetMs), so a single lock attempt uses timeoutMs: 0 to avoid doubling the stall by stacking it on the default 500ms lock wait.
			withPathLock(paths, HISTORY_LOCK_FILE, () => {
				// Creating the directory counts as part of the write: it stays inside the lock and the try so that an uncreatable parent path (ENOTDIR/EACCES) reaches
				// the "warn then throw" branch below instead of throwing outside the lock and being swallowed by the caller's silent catch.
				// `recursive: true` is idempotent, so repeating the call on retry is harmless.
				mkdirSync(dirname(paths.taskHistory), { recursive: true });
				appendFileSync(paths.taskHistory, fileEndsWithNewline(paths.taskHistory) ? line : `\n${line}`, "utf8");
				compactTaskHistory(paths, options);
			}, { timeoutMs: 0 });
			return true;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) {
				// Disk/permission and other non-lock errors: callers silently catch them, so the warning must be handed out before keeping the original throw.
				warnUnpersisted(
					options,
					`closeout history of task ${record.taskId} failed to write to ${paths.taskHistory} (non-lock cause: ${describeError(error)})`,
				);
				throw error;
			}
			busy = error;
		}
		if (Date.now() >= deadline) break;
		sleepSync(intervalMs);
	}

	warnUnpersisted(
		options,
		`closeout history of task ${record.taskId} could not be written to ${paths.taskHistory} (gave up after retrying ${budgetMs}ms for the task history lock): ${busy?.message ?? "lock is held by another process"}`,
	);
	return false;
}

/**
 * Patch `mergedAt` or `droppedUnmergedAt` on an already-archived history record when `worktree merge` / `worktree drop`
 * runs after `finish_task` has already moved the task out of `tasks.json`.
 */
export function patchTaskHistoryWorktreeStatus(
	paths: OrdonPaths,
	taskId: string,
	patch: { mergedAt?: number; droppedUnmergedAt?: number; dismissedFindings?: readonly DismissedFinding[] },
	options: AppendTaskHistoryOptions = {},
): boolean {
	const cleanId = taskId.trim();
	if (!cleanId) return false;
	const budgetMs = Math.max(0, options.retryBudgetMs ?? LOCK_RETRY_BUDGET_MS);
	const intervalMs = Math.max(MIN_RETRY_INTERVAL_MS, options.retryIntervalMs ?? LOCK_RETRY_INTERVAL_MS);
	const deadline = Date.now() + budgetMs;

	let updated = false;
	let busy: ProjectBusyError | undefined;
	for (;;) {
		try {
			withPathLock(paths, HISTORY_LOCK_FILE, () => {
				// Rows may still live in the team-root legacy file, which readers merge before the current file; patch both under the
				// same history lock so a legacy-only (or duplicated) record never reports patched=false with a stale status.
				const legacyFile = legacyLogFile(paths, "task-history.jsonl");
				const historyFiles = legacyFile !== paths.taskHistory ? [legacyFile, paths.taskHistory] : [paths.taskHistory];
				for (const historyFile of historyFiles) {
					const raw = readRegularFileSync(historyFile);
					if (raw === undefined) continue;
					const lines = raw.split("\n").filter((l) => l.trim().length > 0);
					let changed = false;
					const nextLines = lines.map((line) => {
						const parsed = parseHistoryLine(line);
						if (!parsed || parsed.taskId !== cleanId) return line;
						const nextRec: TaskHistoryRecord = { ...parsed };
						let rowChanged = false;
						if (patch.mergedAt !== undefined) {
							nextRec.mergedAt = Math.floor(patch.mergedAt);
							delete nextRec.droppedUnmergedAt;
							rowChanged = true;
						} else if (patch.droppedUnmergedAt !== undefined && nextRec.mergedAt === undefined) {
							nextRec.droppedUnmergedAt = Math.floor(patch.droppedUnmergedAt);
							rowChanged = true;
						}
						if (patch.dismissedFindings && patch.dismissedFindings.length > 0) {
							const cleanIncoming = patch.dismissedFindings.map((f) => ({
								ref: redactCommandSecrets(f.ref),
								reason: redactCommandSecrets(f.reason),
								...(f.at !== undefined ? { at: f.at } : {}),
							}));
							const merged = mergeDismissedFindings(nextRec.dismissedFindings, cleanIncoming);
							if (merged) {
								nextRec.dismissedFindings = merged;
								rowChanged = true;
							}
						}
						if (rowChanged) {
							changed = true;
							return JSON.stringify(nextRec);
						}
						return line;
					});
					if (!changed) continue;
					replaceTaskHistoryAtomic(historyFile, `${nextLines.join("\n")}\n`);
					forgetHistoryFile(resolve(historyFile));
					updated = true;
				}
			}, { timeoutMs: 0 });
			return updated;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) {
				warnUnpersisted(
					options,
					`history patch of task ${cleanId} failed to write to ${paths.taskHistory} (non-lock cause: ${describeError(error)})`,
				);
				throw error;
			}
			busy = error;
		}
		if (Date.now() >= deadline) break;
		sleepSync(intervalMs);
	}

	warnUnpersisted(
		options,
		`history patch of task ${cleanId} could not be written to ${paths.taskHistory} (gave up after retrying ${budgetMs}ms for the task history lock): ${busy?.message ?? "lock is held by another process"}`,
	);
	return false;
}

/** Durable landed-merge marker kept beside task history when the open task ledger and history cannot record `mergedAt` yet. */
export interface PendingWorktreeMergeMarker {
	taskId: string;
	mergedAt: number;
	cleanupIncomplete?: boolean;
	/** Closed history row snapshot kept when the closeout history append could not land yet. */
	historyRecord?: TaskHistoryRecord;
}

function pendingWorktreeMergeMarkerFile(paths: Pick<OrdonPaths, "taskHistory">): string {
	return resolve(dirname(paths.taskHistory), "pending-worktree-merges.json");
}

function readPendingWorktreeMergeMarkers(paths: Pick<OrdonPaths, "taskHistory">): PendingWorktreeMergeMarker[] {
	try {
		const text = readRegularFileSync(pendingWorktreeMergeMarkerFile(paths));
		if (text === undefined) return [];
		const raw = JSON.parse(text) as {
			version?: unknown;
			markers?: unknown;
		};
		if (raw.version !== 1 || !Array.isArray(raw.markers)) return [];
		const out: PendingWorktreeMergeMarker[] = [];
		for (const item of raw.markers) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
			const mergedAt =
				typeof rec.mergedAt === "number" && Number.isFinite(rec.mergedAt) && rec.mergedAt > 0
					? Math.floor(rec.mergedAt)
					: undefined;
			if (!taskId || mergedAt === undefined) continue;
			let historyRecord: TaskHistoryRecord | undefined;
			try {
				const parsedHistory = rec.historyRecord ? parseHistoryLine(JSON.stringify(rec.historyRecord)) : undefined;
				historyRecord = parsedHistory ? normalizeTaskHistoryRecord(parsedHistory) : undefined;
			} catch {
				historyRecord = undefined;
			}
			out.push({
				taskId,
				mergedAt,
				...(rec.cleanupIncomplete === true ? { cleanupIncomplete: true } : {}),
				...(historyRecord ? { historyRecord } : {}),
			});
		}
		return out;
	} catch {
		return [];
	}
}

/** Read a pending landed-merge marker (lock-free snapshot from the atomic marker file). */
export function readPendingWorktreeMergeMarker(
	paths: Pick<OrdonPaths, "taskHistory">,
	taskId: string,
): PendingWorktreeMergeMarker | undefined {
	const cleanId = taskId.trim();
	if (!cleanId) return undefined;
	return readPendingWorktreeMergeMarkers(paths).find((marker) => marker.taskId === cleanId);
}

/** Persist a landed-merge marker under the task-history lock; returns false when no marker storage can be written. */
export function writePendingWorktreeMergeMarker(
	paths: OrdonPaths,
	taskId: string,
	marker: { mergedAt: number; cleanupIncomplete?: boolean; historyRecord?: TaskHistoryRecord },
): boolean {
	const cleanId = taskId.trim();
	const mergedAt = Number.isFinite(marker.mergedAt) && marker.mergedAt > 0 ? Math.floor(marker.mergedAt) : undefined;
	if (!cleanId || mergedAt === undefined) return false;
	try {
		withPathLock(paths, PENDING_MERGE_LOCK_FILE, () => {
			const allExisting = readPendingWorktreeMergeMarkers(paths);
			const prior = allExisting.find((item) => item.taskId === cleanId);
			const existing = allExisting.filter((item) => item.taskId !== cleanId);
			const historyRecord = marker.historyRecord ? normalizeTaskHistoryRecord(marker.historyRecord) : prior?.historyRecord;
			const cleanupIncomplete = marker.cleanupIncomplete === true ? true : marker.cleanupIncomplete === false ? undefined : prior?.cleanupIncomplete;
			const next: PendingWorktreeMergeMarker[] = [
				...existing,
				{
					taskId: cleanId,
					mergedAt,
					...(cleanupIncomplete === true ? { cleanupIncomplete: true } : {}),
					...(historyRecord ? { historyRecord } : {}),
				},
			];
			const file = pendingWorktreeMergeMarkerFile(paths);
			mkdirSync(dirname(file), { recursive: true });
			replaceFileAtomic(`${file}.${process.pid}.tmp`, file, (tmpPath) => {
				writeFileSync(tmpPath, `${JSON.stringify({ version: 1, markers: next })}\n`, "utf8");
			});
		});
		return true;
	} catch {
		return false;
	}
}

/** Clear a pending landed-merge marker once the task closes or is reworked; best-effort. */
export function clearPendingWorktreeMergeMarker(paths: OrdonPaths, taskId: string): void {
	const cleanId = taskId.trim();
	if (!cleanId) return;
	try {
		withPathLock(paths, PENDING_MERGE_LOCK_FILE, () => {
			const existing = readPendingWorktreeMergeMarkers(paths);
			const next = existing.filter((marker) => marker.taskId !== cleanId);
			if (next.length === existing.length) return;
			const file = pendingWorktreeMergeMarkerFile(paths);
			mkdirSync(dirname(file), { recursive: true });
			replaceFileAtomic(`${file}.${process.pid}.tmp`, file, (tmpPath) => {
				writeFileSync(tmpPath, `${JSON.stringify({ version: 1, markers: next })}\n`, "utf8");
			});
		});
	} catch {
		// Best-effort cleanup; a stale marker for a closed/reworked task is harmless unless another round reuses the id.
	}
}

/** Record dismissed findings onto an already-archived task in `task-history.jsonl` (merges by finding ref, M13-redacted). */
export function recordHistoryDismissedFindings(
	paths: OrdonPaths,
	taskId: string,
	dismissedFindings: readonly DismissedFinding[],
	options: AppendTaskHistoryOptions = {},
): boolean {
	if (!dismissedFindings.length) return false;
	return patchTaskHistoryWorktreeStatus(paths, taskId, { dismissedFindings }, options);
}

/* Checks whether a non-empty JSONL file ends with `
`: only ENOENT or a 0-byte file return true; any error or short read returns false conservatively - one extra blank line beats gluing a broken record. */
function fileEndsWithNewline(filePath: string): boolean {
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (size <= 0) return true;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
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

/* Bytes sampled from the head of each 64KB chunk to classify it as sparse JSONL or dense newline runs. */
const HISTORY_SCAN_PROBE_BYTES = 256;
/* Probe newline count (>= 1 per 32 sampled bytes) that switches the chunk to a plain byte scan. */
const HISTORY_SCAN_DENSE_NEWLINES = 8;
/* Per-chunk `indexOf` hit ceiling: a sparse head followed by a dense tail falls back to the byte scan mid-chunk. */
const HISTORY_SCAN_INDEXOF_HIT_LIMIT = 2_048;

/*
 * Counts the newline bytes of the history file (stops early at that ceiling): the compaction decision must not decode and split the whole history.
 *
 * Scans in fixed 64KB chunks with O(1) extra memory. Sparse JSONL (the production shape: 5,000 lines / ~3.2MB at the compaction threshold) is counted
 * with native `Buffer.indexOf` (memchr) instead of a per-byte JS loop; on a synthetic 5,000-line / 3.19MB file the median full scan drops from ~2.5ms
 * to ~0.34ms. Dense newline floods regress under repeated `indexOf` calls (~150ms vs ~4ms for 3MB of `\n`), so each chunk probes its first 256 bytes
 * and uses the byte loop when they hold >= 8 newlines (~1 per 32 bytes); a per-chunk hit ceiling additionally bounds a sparse head plus dense tail.
 * The chunk buffer is reused, so `indexOf` results must be checked against `read` (stale bytes past a short tail read may contain newlines).
 */
export function countHistoryNewlines(filePath: string, threshold: number): number {
	const fd = openSync(filePath, "r");
	try {
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let count = 0;
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			if (read <= 0) return count;
			const probe = Math.min(HISTORY_SCAN_PROBE_BYTES, read);
			let probeHits = 0;
			for (let i = 0; i < probe; i += 1) {
				if (chunk[i] === 0x0a) {
					probeHits += 1;
					if (probeHits >= HISTORY_SCAN_DENSE_NEWLINES) break;
				}
			}
			if (probeHits >= HISTORY_SCAN_DENSE_NEWLINES) {
				for (let i = 0; i < read; i += 1) if (chunk[i] === 0x0a) count += 1;
			} else {
				let pos = 0;
				let hits = 0;
				for (;;) {
					const idx = chunk.indexOf(0x0a, pos);
					if (idx === -1 || idx >= read) break;
					count += 1;
					pos = idx + 1;
					hits += 1;
					if (hits >= HISTORY_SCAN_INDEXOF_HIT_LIMIT) {
						for (let i = pos; i < read; i += 1) if (chunk[i] === 0x0a) count += 1;
						break;
					}
				}
			}
			if (count > threshold) return count;
		}
	} finally {
		closeSync(fd);
	}
}

/* Compacts the file down to the most recent `MAX_TASK_HISTORY` entries once the threshold is exceeded (must run inside the caller's task-history lock). */
function compactTaskHistory(paths: OrdonPaths, options?: Pick<AppendTaskHistoryOptions, "maxEntries" | "compactThreshold">): void {
	try {
		const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? MAX_TASK_HISTORY));
		const threshold = Math.max(maxEntries, Math.floor(options?.compactThreshold ?? TASK_HISTORY_COMPACT_THRESHOLD));
		// Fast O(bytes) newline scan stops as soon as `threshold` is crossed; avoids decoding/parsing on ordinary appends.
		if (countHistoryNewlines(paths.taskHistory, threshold) <= threshold) return;
		// Pre-load the cached/incrementally-parsed current + legacy history BEFORE taking `state.sqlite`:
		// we already hold the exclusive `task-history.sqlite` lock so neither file can change while we hold it,
		// avoiding double full-file reads and 5,500-line JSON parses inside `state.sqlite`.
		const currentEntry = loadHistoryEntry(paths.taskHistory, true);
		if (currentEntry.records.length <= threshold) return;
		const legacy = legacyLogFile(paths, "task-history.jsonl");
		const legacyEntry = legacy !== paths.taskHistory ? loadHistoryEntry(legacy, true) : EMPTY_HISTORY_FILE_ENTRY;
		// The lock order is fixed as "history lock -> state lock" with `timeoutMs: 0` (non-blocking) on the state side:
		// when another foreground holds the state lock to commit a task ledger read-modify-write, this round skips compaction (the next append retries),
		// never queuing for it, since that would deadlock against the path that writes the ledger inside the state lock and appends history outside it.
		// The ledger is read after acquiring the lock so the protected set reflects the committed snapshot from the same instant as the write (avoiding a stale
		// pre-commit snapshot that would clip a freshly attached active parent task).
		withStateLock(
			paths,
			() => compactTaskHistoryLocked(paths, currentEntry, legacyEntry, maxEntries),
			{ timeoutMs: 0 },
		);
	} catch {
		// State lock busy (or compaction failed): skip compaction this round without affecting the history append.
	}
}

/* Atomically rewrites the history file and cleans up the half-written `.tmp` when writing or renaming fails, so no orphan temp file is left under `logs/`. */
export function replaceTaskHistoryAtomic(targetPath: string, content: string): void {
	replaceFileAtomic(`${targetPath}.${process.pid}.tmp`, targetPath, (tmpPath) => {
		writeFileSync(tmpPath, content, "utf8");
	});
}

/* Performs the actual trim (the caller already holds both the task-history lock and the state lock). */
function compactTaskHistoryLocked(
	paths: OrdonPaths,
	currentEntry: HistoryFileCache,
	legacyEntry: HistoryFileCache,
	maxEntries: number,
): void {
	const kept = currentEntry.records;
	const keepIds = protectedAncestryIdsFromEntries(paths, currentEntry, legacyEntry);
	// With an unreadable ledger the active parent chain cannot be determined, so exceeding the threshold for now beats clipping: the next round after the ledger recovers compacts.
	if (!keepIds) return;
	const recentFrom = Math.max(0, kept.length - maxEntries);
	const trimmed = kept.filter((row, index) => index >= recentFrom || keepIds.has(row.taskId));
	replaceTaskHistoryAtomic(paths.taskHistory, `${trimmed.map((item) => JSON.stringify(item)).join("\n")}\n`);
	forgetHistoryFile(resolve(paths.taskHistory));
}

function tryIncrementalHistoryRead(filePath: string, cached: HistoryFileCache): HistoryFileCache | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const fdSt = fstatSync(fd);
		if (!fdSt.isFile() || fdSt.ino !== cached.ino || fdSt.size < cached.committedOffset || fdSt.size <= cached.size) {
			return undefined;
		}
		const len = fdSt.size - cached.committedOffset;
		const buf = Buffer.allocUnsafe(len);
		let totalRead = 0;
		while (totalRead < len) {
			const n = readSync(fd, buf, totalRead, len - totalRead, cached.committedOffset + totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		if (totalRead !== len) return undefined;
		const lastNl = buf.lastIndexOf(0x0a);
		const committedLen = lastNl >= 0 ? lastNl + 1 : 0;
		const trailingText = committedLen < buf.length ? buf.subarray(committedLen).toString("utf8") : "";
		// Fall back to full read if the file ends with an unterminated non-empty line so a later append never duplicates it.
		if (trailingText.trim().length > 0) return undefined;
		const committedText = committedLen > 0 ? buf.subarray(0, committedLen).toString("utf8") : "";
		const appended = committedText ? parseHistoryText(committedText) : [];
		const nextRecords = appended.length > 0 ? [...cached.records, ...appended] : cached.records;
		const nextById = appended.length > 0 ? new Map(cached.byId) : cached.byId;
		for (const rec of appended) nextById.set(rec.taskId, rec);
		return {
			ino: fdSt.ino,
			size: fdSt.size,
			mtimeMs: fdSt.mtimeMs,
			ctimeMs: fdSt.ctimeMs,
			key: `${fdSt.ino}:${fdSt.mtimeMs}:${fdSt.ctimeMs}:${fdSt.size}`,
			bytes: fdSt.size,
			committedOffset: cached.committedOffset + committedLen,
			records: nextRecords,
			byId: nextById,
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

/**
 * Loads one task-history file through the `(ino, size, mtimeMs, ctimeMs)` + incremental byte-offset hash cache.
 *
 * - file missing (including an unmigrated legacy location): returns an empty entry, which is normal;
 * - with `strict: true` a read failure is **thrown** so the closeout guard can refuse to fail open (EISDIR/EACCES must not silently mean "no history");
 * - the default lenient mode serves display paths and falls back to an empty entry on read failure without disturbing the TUI.
 */
function loadHistoryEntry(filePath: string, strict = false): HistoryFileCache {
	const cacheKey = resolve(filePath);
	let before: ReturnType<typeof statSync> | undefined;
	try {
		before = statSync(cacheKey);
	} catch (error) {
		forgetHistoryFile(cacheKey);
		// A missing file (including the unmigrated legacy location) is normal; any other stat failure follows the strict/lenient contract.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" && strict) throw error;
		return EMPTY_HISTORY_FILE_ENTRY;
	}
	const fingerprint = `${before.ino}:${before.mtimeMs}:${before.ctimeMs}:${before.size}`;
	if (!before.isFile()) {
		forgetHistoryFile(cacheKey);
		// A FIFO placeholder reads as empty history without blocking (like a missing file); a directory/special file is a read failure.
		if (before.isFIFO()) return EMPTY_HISTORY_FILE_ENTRY;
		if (strict) throw new Error(`task history path is not a regular file: ${cacheKey}`);
		return EMPTY_HISTORY_FILE_ENTRY;
	}
	const cached = historyFileCache.get(cacheKey);
	if (cached && cached.key === fingerprint) {
		historyCacheCounters.hits += 1;
		return cached;
	}
	// Monotonic append fast path on same inode: read and parse only the newly appended delta bytes.
	if (
		cached &&
		cached.ino === before.ino &&
		cached.committedOffset >= 0 &&
		before.size > cached.size &&
		before.size >= cached.committedOffset
	) {
		const incremental = tryIncrementalHistoryRead(cacheKey, cached);
		if (incremental) {
			historyCacheCounters.hits += 1;
			rememberHistoryFile(cacheKey, incremental);
			return incremental;
		}
	}
	historyCacheCounters.misses += 1;
	forgetHistoryFile(cacheKey);
	if (before.size === 0) {
		const emptyEntry: HistoryFileCache = {
			ino: before.ino,
			size: 0,
			mtimeMs: before.mtimeMs,
			ctimeMs: before.ctimeMs,
			key: fingerprint,
			bytes: 0,
			committedOffset: 0,
			records: [],
			byId: new Map(),
		};
		// Cache an empty file too: a refresh loop must not keep re-reading a legitimately empty history.
		rememberHistoryFile(cacheKey, emptyEntry);
		return emptyEntry;
	}
	const read = readRegularFileDetailedSync(cacheKey);
	if (!read.ok) {
		if (read.reason === "fifo" || read.reason === "missing") return EMPTY_HISTORY_FILE_ENTRY;
		if (read.reason === "error") {
			if (strict) throw read.error;
			return EMPTY_HISTORY_FILE_ENTRY;
		}
		if (strict) throw new Error(`task history path is not a regular file (${read.detail}): ${cacheKey}`);
		return EMPTY_HISTORY_FILE_ENTRY;
	}
	const buffer = read.bytes;
	const records = parseHistoryText(read.text);
	const byId = new Map<string, TaskHistoryRecord>();
	for (const rec of records) byId.set(rec.taskId, rec);
	const lastNl = buffer.lastIndexOf(0x0a);
	const committedOffset = buffer.length === 0 || lastNl === buffer.length - 1 ? buffer.length : -1;
	const entry: HistoryFileCache = {
		ino: before.ino,
		size: buffer.length,
		mtimeMs: before.mtimeMs,
		ctimeMs: before.ctimeMs,
		key: fingerprint,
		bytes: buffer.length,
		committedOffset,
		records,
		byId,
	};
	// Re-stat after reading: the entry is only stored when the file did not change in between and the size matches the bytes read,
	// so a parse result from a window in which compaction/replacement happened can never be attached to a newer signature.
	const after = historyFingerprint(cacheKey);
	if (after && after.key === fingerprint && after.size === buffer.length) {
		rememberHistoryFile(cacheKey, entry);
	}
	return entry;
}

function readHistoryFile(filePath: string, strict = false): TaskHistoryRecord[] {
	return cloneHistoryRecords(loadHistoryEntry(filePath, strict).records);
}

/* Reads every line of both history files (legacy location first, current file second, preserving old -> new order; `strict` is forwarded to the single-file reader). */
function readAllHistoryRows(paths: Pick<OrdonPaths, "root" | "taskHistory">, strict = false): TaskHistoryRecord[] {
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const legacyRows = legacy !== paths.taskHistory ? readHistoryFile(legacy, strict) : [];
	const currentRows = readHistoryFile(paths.taskHistory, strict);
	return legacyRows.length > 0 ? [...legacyRows, ...currentRows] : currentRows;
}

/**
 * Return a cached read-only `taskId -> TaskHistoryRecord` hash map across legacy and current `task-history.jsonl` files.
 * O(1) with zero copying when unchanged, and O(delta) on monotonic appends. Callers must not mutate returned records.
 */
export function readTaskHistoryMap(
	paths: Pick<OrdonPaths, "root" | "taskHistory">,
	strict = false,
): ReadonlyMap<string, TaskHistoryRecord> {
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const legacyEntry = legacy !== paths.taskHistory ? loadHistoryEntry(legacy, strict) : EMPTY_HISTORY_FILE_ENTRY;
	const currentEntry = loadHistoryEntry(paths.taskHistory, strict);
	if (legacyEntry.byId.size === 0) return currentEntry.byId;
	if (currentEntry.byId.size === 0) return legacyEntry.byId;
	let inner = mergedHistoryMapCache.get(currentEntry);
	if (!inner) {
		inner = new WeakMap();
		mergedHistoryMapCache.set(currentEntry, inner);
	}
	const existing = inner.get(legacyEntry);
	if (existing) return existing;
	// Legacy entries first, current entries overwrite on duplicate id (preserving old -> new precedence).
	const merged = new Map<string, TaskHistoryRecord>(legacyEntry.byId);
	for (const [id, rec] of currentEntry.byId) merged.set(id, rec);
	inner.set(legacyEntry, merged);
	return merged;
}

/** O(1) lookup of a single archived task record by `taskId` via the incremental history hash cache. */
export function lookupTaskHistoryById(
	paths: Pick<OrdonPaths, "root" | "taskHistory">,
	taskId: string,
	strict = false,
): TaskHistoryRecord | undefined {
	const cleanId = taskId.trim();
	if (!cleanId) return undefined;
	const currentEntry = loadHistoryEntry(paths.taskHistory, strict);
	const hit = currentEntry.byId.get(cleanId);
	if (hit) return hit;
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	if (legacy === paths.taskHistory) return undefined;
	return loadHistoryEntry(legacy, strict).byId.get(cleanId);
}

/* Reads the active team's `.pi/ordon/teams/<name>/logs/task-history.jsonl` (merging the legacy flat location `<team-root>/task-history.jsonl`, old -> new order, at most the 200 most recent entries by default). */
export function readTaskHistory(paths: Pick<OrdonPaths, "root" | "taskHistory">, limit = 200): TaskHistoryRecord[] {
	if (limit <= 0) return [];
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const legacyRecords = legacy !== paths.taskHistory ? loadHistoryEntry(legacy, false).records : [];
	const currentRecords = loadHistoryEntry(paths.taskHistory, false).records;
	const total = legacyRecords.length + currentRecords.length;
	if (total === 0) return [];
	if (legacyRecords.length === 0) {
		const slice = currentRecords.length > limit ? currentRecords.slice(-limit) : currentRecords;
		return cloneHistoryRecords(slice);
	}
	if (currentRecords.length >= limit) {
		return cloneHistoryRecords(currentRecords.slice(-limit));
	}
	const needLegacy = limit - currentRecords.length;
	const legacySlice = legacyRecords.length > needLegacy ? legacyRecords.slice(-needLegacy) : legacyRecords;
	return [...cloneHistoryRecords(legacySlice), ...cloneHistoryRecords(currentRecords)];
}

/**
 * Reads the whole task history without truncation.
 *
 * Explicitly attaching or deriving a legacy parent must not look at the 200 most recent entries only: once history exceeds that window, still-valid parent chains are reported
 * as "parent task not found", and `rootTaskId` would derive to an intermediate task instead of the root.
 */
export function readTaskHistoryAll(paths: Pick<OrdonPaths, "root" | "taskHistory">): TaskHistoryRecord[] {
 // Strict mode: read failures (EISDIR/EACCES...) throw instead of silently counting as empty history. The closeout guard and parent-chain walks rely on it;
 // silently degrading to "this parent is not in the history" would misjudge still-in-flight grandchildren as non-descendants and let the closeout fail open.
	return readAllHistoryRows(paths, true);
}

/**
 * On-disk compaction additionally preserves the "active-task parent-chain closure": for every `parentTaskId` in the active ledger, the closed parents reached by walking up
 * the history (including the legacy file) stay on disk even beyond the `MAX_TASK_HISTORY` window, otherwise compaction still breaks the chain.
 *
 * Lock reuse conclusion: `readTaskLedger` is a lock-free pure read (`tasks.json` is swapped by `writeJsonAtomic`, so the snapshot read is always complete),
 * and calling it inside the task-history lock never waits on `state.sqlite` in reverse, so the two locks cannot form a cycle and reuse is safe.
 *
 * Returning `undefined` means the ledger is unreadable: the active parent chain cannot be determined then, so compaction must skip this round conservatively - otherwise
 * closed parents still referenced by active tasks would be clipped and the closeout guard would not find the grandchildren once the ledger recovered.
 */
function protectedAncestryIdsFromEntries(
	paths: OrdonPaths,
	currentEntry: HistoryFileCache,
	legacyEntry: HistoryFileCache,
): Set<string> | undefined {
	const keep = new Set<string>();
	try {
		const lookup = (id: string): TaskHistoryRecord | undefined => currentEntry.byId.get(id) ?? legacyEntry.byId.get(id);
		const ledger = readTaskLedger(paths);
		const liveIds = new Set(ledger.keys());
		for (const rec of ledger.values()) {
			let cursor = rec.parentTaskId?.trim();
			const seen = new Set<string>();
			// Rows of the live ledger are still on disk themselves (`tasks.json`), so they need no protection in history; the closure is collected upwards within the history section only.
			while (cursor && !seen.has(cursor) && !liveIds.has(cursor)) {
				seen.add(cursor);
				keep.add(cursor);
				cursor = lookup(cursor)?.parentTaskId?.trim();
			}
		}
	} catch {
		// Ledger unreadable: postpone compaction conservatively (no trim this round) to keep the closeout guard's active-parent blocking; the history write itself is unaffected.
		return undefined;
	}
	return keep;
}
