import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { ProjectBusyError, withStateLock, type NotPromise } from "../project/lock.js";
import { assertSafeName, legacyLogFile, MemberPathEscapeError, reportFile, SessionFileEscapeError, type OrdonPaths } from "../project/paths.js";
import { isContextMode, WORKTREE_FILE_CATEGORIES, type ContextMode, type WorktreeFileCategory } from "../rack/rack-protocol.js";
import { writeJsonAtomic } from "../team/team.js";
import {
	normalizeDismissedFindingsLenient,
	normalizeFindingRef,
	normalizeTaskTitle,
	toStoredBrief,
	toTaskContract,
	type DismissedFinding,
	type StoredBrief,
	type TaskContract,
	type WriteScopeEntry,
} from "./brief.js";
import {
	normalizeDeliverableVerdict,
	type DeliverableDecisionBrief,
	type DeliverableVerdict,
	type DeliverableVerificationItem,
	type ReviewVerdictStatus,
} from "./deliverable.js";
import type { TaskLifecycleState } from "./inject.js";
import { redactCommandSecrets } from "./report.js";
import { readRegularFileDetailedSync, readRegularFileSync } from "./safe-read-file.js";
import { reportStatKey, type PendingTask, type StoredTask, type TaskStart } from "./task-journal.js";
import {
	normalizeDependencyBlockLenient,
	normalizeDispatchSpecLenient,
	normalizeTaskDependenciesLenient,
	type TaskDependency,
	type TaskDependencyBlock,
	type TaskDispatchSpec,
} from "./task-deps.js";
import { normalizeStoredPlan, type TaskPlanSnapshot } from "./task-plan.js";
import type { WorktreeRecord } from "./worktree.js";

/* Snapshot of a single task running in flight (exists only before the current execution round settles to disk; when closing out, the task itself stays in the unified ledger). */
export interface TaskRunSnapshot {
	sessionId?: string;
	sender: string;
	generation: number;
	acceptedAt: number;
	started?: TaskStart;
	isolate?: boolean;
	worktreeId?: string;
	readOnly?: boolean;
	contextMode?: ContextMode;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	reworkPrompt?: string;
	reworkWorktree?: WorktreeRecord;
	priorReportKey?: string;
}

/** Per-category net diff breakdown persisted on `DeliverableDiffStat` for zero-subprocess `[ACCEPT]` cards. */
export interface DeliverableDiffCategoryStat {
	category: WorktreeFileCategory;
	files: number;
	added: number;
	deleted: number;
	binary?: number;
}

/** Lightweight net diff summary cached on a task record at `deliver` time so `[READY]` renders without spawning git. */
export interface DeliverableDiffStat {
	files: number;
	added: number;
	deleted: number;
	binary?: number;
	byCategory?: DeliverableDiffCategoryStat[];
}

/** Compact verdict written back onto a subject task when a linked `reviewOf` review task completes. */
export interface TaskReviewVerdict {
	status: ReviewVerdictStatus;
	reviewer: string;
	reviewerLabel: string;
	reviewerGeneration?: number;
	reviewTaskId: string;
	/** Deliverable version of the subject task that this verdict evaluated (omitted when subject had no versioned deliverable). */
	forVersion?: number;
	/** Compact M13-redacted one-line summary from the review deliverable. */
	summary?: string;
	/** Relative path to the reviewer's deliverable or report file. */
	reportPath?: string;
	at: number;
}

/* Unified single source of truth task record (version=2, persisted to the active team's `.pi/ordon/teams/<name>/tasks.json`). */
export interface UnifiedTaskRecord {
	taskId: string;
	target: string;
	assigner: string;
	assignerLabel: string;
	assignerDepartment?: string;
	assignerGeneration?: number;
 /* Short task title of <= 20 characters (optional; used by the tree view, wait tree and member superior summaries). */
	title?: string;
 /* Task id of the direct superior task (forming a multi-level task tree; empty for the root task). */
	parentTaskId?: string;
 /* Task id of the owning top-level root task (used to aggregate history and cost per big goal). */
	rootTaskId?: string;
	/** Formal review linkage: subject taskId this review task is reviewing (`create_task({ reviewOf })`). */
	reviewOf?: string;
	/** Deliverable version of `reviewOf` captured when this review task was dispatched. */
	reviewOfVersion?: number;
	/** Latest verdict written back onto this subject task by a completed linked `reviewOf` task. */
	reviewVerdict?: TaskReviewVerdict;
	/** Follow-up conversion linkage: upstream review/analysis taskId from which this task inherited report, files, and context (`create_task({ followUpOf })`). */
	followUpOf?: string;
	/** Optional finding reference label (e.g. `"#1"`) tying this follow-up task to a specific finding in `followUpOf`. */
	findingRef?: string;
	/** Findings from this review/analysis task explicitly dismissed with rationale (`finish_task({ dismissedFindings })`). */
	dismissedFindings?: DismissedFinding[];
	/** Explicit upstream execution dependencies (`delivered` / `accepted` / `merged`) declared via `create_task({ dependsOn })`. */
	dependsOn?: TaskDependency[];
	/** `true` while this task has not been dispatched to its target yet because one or more `dependsOn` gates are still unmet. */
	waitingDependency?: boolean;
	/** Originating homogeneous `MemberPool` name when this task was dispatched to a pool. */
	pool?: string;
	/** `true` while this task sits in `pool`'s shared waiting queue awaiting an idle eligible member. */
	waitingPool?: boolean;
	/** Optional member names excluded from claiming this pool task (e.g. excluding a subject task's author from an eval). */
	excludeTargets?: string[];
	/** Optional pinned pool member for rework / fail-loop affinity: waits until this member is idle unless they leave the pool. */
	pinnedMember?: string;
	/** Optional parent live workflow id when created by the `workflow` engine. */
	workflowId?: string;
	/** Optional node id within `workflowId`. */
	workflowNodeId?: string;
	/** Optional node kind (`"work"` | `"gate"` | `"eval"`) within `workflowId`. */
	workflowNodeKind?: "work" | "gate" | "eval";
	/** True when this task drives conditional/gate workflow routing and must submit an explicit `deliver({ verdict: "pass" | "fail" })`. */
	requireVerdict?: boolean;
	/** Non-empty block metadata when an upstream dependency failed, was cancelled/stopped, or had its worktree dropped unmerged. */
	dependencyBlock?: TaskDependencyBlock;
	/** Original dispatch options persisted while `waitingDependency === true` so activation (or restart recovery) cuts a fresh worktree with the exact contract. */
	dispatchSpec?: TaskDispatchSpec;
	/** Explicit context strategy requested on dispatch (`continue` / `fresh` / `distilled`). */
	contextMode?: ContextMode;
	/** Objective first-round programmatic check result (`true` = all checks passed on v1, `false` = failed on v1). Preserved across rework rounds. */
	firstCheckPassed?: boolean;
	/** Timestamp (ms) when this task's isolated worktree was merged into its target branch (`worktree merge` or `finish_task({ merge: true })`). */
	mergedAt?: number;
	/** Timestamp (ms) when this task's isolated worktree was discarded without being merged (`worktree drop`). */
	droppedUnmergedAt?: number;
	text: string;
	/** Verbatim task goal persisted independently of rendered display text (zero reverse-parsing). */
	goal?: string;
	/** Structured optional contract fields (`files`/`writeScope`/`context`/`boundaries`/`verify`) persisted independently of rendered display text. */
	contract?: TaskContract;
	/**
	 * Legacy/compat combined structured snapshot (`goal` + `contract`), kept in sync for older readers.
	 */
	brief?: StoredBrief;
	taskFile?: string;
	state: TaskLifecycleState;
	worktreeBranch?: string;
	/** Shared pipeline worktree id (`wf-*`) when a workflow step executes inside its owning workflow's worktree rather than a per-task worktree. */
	worktreeId?: string;
	/** Git HEAD commit SHA captured when this step started writing in a shared pipeline worktree (used for incremental `writeScope` verification). */
	worktreeStartCommit?: string;
 /* Read-only analysis work-order marker: no worktree, no main write lock, and a read-only guard during execution (only `.pi/ordon/tmp/` is writable). */
	readOnly?: boolean;
	/** Clean-room independent acceptance marker (explorer only; forces `readOnly: true` and inherits only the root task's unbiased requirement & acceptance criteria). */
	independent?: boolean;
	reportPath: string;
	/** Latest immutable deliverable version persisted via `deliver` (`1`, `2`, ...). */
	deliverableVersion?: number;
	/** Absolute path of the latest persisted deliverable (`members/<dir>/deliverables/<taskId>.v<N>.md`). */
	deliverablePath?: string;
	/**
	 * SHA-256 of the latest committed deliverable (`fields` + `body`): the **durable** idempotency key that survives host restarts, so an
	 * identical resubmission from a stale `[TASKS]` view replays the committed version instead of allocating a new one.
	 */
	deliverableDigest?: string;
	/**
	 * SHA-256 of the whole committed deliverable document: a file rewritten in place keeps the embedded digest line, so only the file hash proves
	 * that the bytes the superior is pointed at are still the committed ones. Absent on rows written before this field existed.
	 */
	deliverableFileHash?: string;
	/**
	 * The committed deliverable's receipt has not been routed to the superior yet (`true` only while the run can still recover it): a replay of
	 * the identical submission re-sends the receipt once and clears it, so an interrupted process never leaves the superior unnotified.
	 */
	deliverableReceiptPending?: boolean;
	/** Lightweight cached worktree diff stat captured at `deliver` time for zero-subprocess `[READY]` rendering. */
	deliverableDiffStat?: DeliverableDiffStat;
	/** Repo-relative modified/untracked file paths captured from the task's isolated worktree at `deliver` time (used for zero-subprocess write-overlap warnings while unmerged). */
	deliverableTouchedFiles?: string[];
	/** Compact M13-redacted one-line verification summary extracted from `deliver.fields.verification` for `[READY]`. */
	deliverableVerifySummary?: string;
	/** Compact conclusion-first decision snapshot persisted at `deliver` time for zero-IO `[ACCEPT]` cards. */
	deliverableDecision?: DeliverableDecisionBrief;
	/** Explicit structured verdict (`"pass"` | `"fail"`) submitted via `deliver({ verdict })` (drives workflow conditional edges). */
	deliverableVerdict?: DeliverableVerdict;
	/** Latest unresolved M13-redacted `report(kind="blocker")` one-line summary for `[READY]` `BLOCKED` bucket (cleared on deliver/rework/superior talk/finish). */
	lastBlockerText?: string;
	/** Timestamp (ms) of the latest unresolved blocker report. */
	lastBlockerAt?: number;
	lastReportText?: string;
 /* Body of the latest rework_task demand (persisted in the ledger and injected with [TASKS] Current to survive compression). */
	lastReworkText?: string;
 /* Number of rework rounds triggered via rework_task (0/omitted for the initial run; 1+ for rework rounds). */
	reworkCount?: number;
 /* Workflow/task-scoped shared board (<= 2,000 chars, M13 redacted; used for Boss root workflows and auto-cleaned when finish_wf removes the task). */
	board?: string;
 /* Task-scoped handover notes (newest-first, bounded to MAX_NOTES_CHARS; preserved across rework and auto-cleaned when finish_task removes the task). */
	notes?: string[];
	reportedDone?: boolean;
	/** Monotonic state revision bumped on create, deliver/turn-end, rework, and contract update; used to discard stale queued notifications before injection. */
	stateRevision?: number;
	createdAt: number;
	/** Epoch ms when all `dependsOn` gates became satisfied (enables exact upstream-wait vs queue-wait split). */
	dependenciesSatisfiedAt?: number;
	/** Epoch ms when the task first began active execution (persisted across rounds & restarts). */
	startedAt?: number;
	/** Epoch ms when the current execution or rework round began (reset on each `rework_task`). */
	roundStartedAt?: number;
	/** Cumulative milliseconds this task spent frozen under team pause during the current round (excluded from `[Time check]`). */
	pausedDurationMs?: number;
	/** Epoch ms of the latest persisted meaningful progress (`report(progress)`, `plan` update, or round start). */
	lastProgressAt?: number;
	/** Epoch ms of the latest delivery/turn-end transition into `pending_review` (cleared on rework). */
	deliveredAt?: number;
	/** Epoch ms when the latest linked `reviewOf` review task started for this subject task (cleared on rework). */
	reviewStartedAt?: number;
	/** Epoch ms when the latest linked `reviewOf` review task finished for this subject task (cleared on rework). */
	reviewFinishedAt?: number;
 /* Roster generation of the executor (avoids cross-file joins). */
	generation?: number;
 /* Last state written to metrics.jsonl, used to avoid double billing and to back-fill the done metric of an early closeout. */
	metricStatus?: "done" | "unknown" | "failed";
 /* Personal self-driven step plan maintained by the executor for this work order (archived into the report at closeout). */
	plan?: TaskPlanSnapshot;
 /* In-flight execution snapshot; cleared once the round settles to disk, while the task itself stays until `finish_task` closes it. */
	run?: TaskRunSnapshot;
	/**
  * Rework registration that has no sessionId, claiming a directory (execution credential): such a registration cannot write `run` (`toStoredTask` reads only sessionId rows),
  * yet the work still needs its isolated directory. Cleanup rule: the exact same lifecycle as `run` -
  * removed by `clearTaskRun` on submit/failure/stop/closeout/recovery cleanup, and also removed when a member session resumes and writes `run` (from then on `run` is the credential).
	 */
	worktreeClaim?: WorktreeClaim;
}

/* Directory claim made by a rework registration (path + creation timestamp, used to reject a directory that has since been replaced). */
export interface WorktreeClaim {
	path: string;
	createdAt: number;
	/**
  * Process pid of the claimant (optional; old ledgers lack this field): cross-foreground/cross-process recovery cleanup relies on it to tell whether the owner is alive.
  * When missing, it is cleaned up as an orphan per the old semantics; unknown fields are passed through verbatim on read, leaving the read/write path untouched.
	 */
	ownerPid?: number;
	/**
  * Runtime instance id of the claimant (optional): tells several `OrdonRuntime` instances in one process apart (e.g. `/new`, a team switch, or a new instance after
  * `stop()`), so a claim left behind by a stopped in-process instance is not kept forever by `ownerPid === process.pid`.
	 */
	ownerInstanceId?: string;
}

export function bumpTaskStateRevision(rec: Pick<UnifiedTaskRecord, "stateRevision">): number {
	const next =
		typeof rec.stateRevision === "number" && Number.isFinite(rec.stateRevision) && rec.stateRevision >= 1
			? Math.floor(rec.stateRevision) + 1
			: 1;
	rec.stateRevision = next;
	return next;
}

type LegacyAssignedRecord = Omit<UnifiedTaskRecord, "generation" | "run">;

/**
 * Legal ledger states: the same set as `inject.ts`'s `TaskLifecycleState`.
 *
 * The disk validation in `src/rack/member-tasks.ts` carries the same literals: the rack child process runs with `--experimental-strip-types`,
 * so it can only value-import `.ts`-suffixed modules and cannot import the constant here; both copies are held together by
 * `test/workflow/task-store-state-set-drift.test.ts` (F10), which statically imports the rack copy and pins "both sides judge the same broken ledger identically".
 * `TaskLedgerStatesCoverLifecycle` makes a future state added to `TaskLifecycleState` fail typecheck unless `TASK_LEDGER_STATES` grows with it.
 */
export const TASK_LEDGER_STATES = ["active", "queued", "pending_review"] as const satisfies readonly TaskLifecycleState[];

/** Widened string-form check: the constant above is a literal tuple, so disk values must be narrowed before `.some` sees them. */
const isTaskLedgerState = (state: unknown): state is TaskLifecycleState =>
	typeof state === "string" && TASK_LEDGER_STATES.some((valid) => valid === state);

/** `true` only while `TASK_LEDGER_STATES` covers every `TaskLifecycleState` member; the drift guard test asserts this is `true`. */
export type TaskLedgerStatesCoverLifecycle = Exclude<
	TaskLifecycleState,
	(typeof TASK_LEDGER_STATES)[number]
> extends never
	? true
	: false;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Thrown when the ledger file **exists but cannot be read** (0 bytes, broken JSON, missing required fields on version/entries).
 *
 * It must be strictly distinguished from "file absent => empty ledger": the latter is a normal first run, the former is user data corruption,
 * and silently treating it as an empty ledger would let member status blocks, `get_task` and the next write erase every work order at once.
 */
export class TaskLedgerCorruptError extends Error {
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`Task ledger is corrupt and cannot be read (${reason}): ${path}`);
		this.name = "TaskLedgerCorruptError";
		this.path = path;
	}
}

/* Ledger `text` may be missing or not a string (old versions, external tools or manual edits): normalised at the read boundary. */
function normalizeLedgerText(text: unknown): string {
	if (typeof text === "string") return text;
	if (typeof text === "number" || typeof text === "boolean") return String(text);
	return "";
}

/**
 * Lift a v1 legacy snapshot row into the unified record shape **without** resolving its deliverable report path.
 *
 * `reportFile` is deliberately left to the per-row caller (`readTaskLedger`): computing it here made a single member directory that
 * escapes `members/` throw while lifting, which aborted the whole snapshot read and made every other row look corrupt.
 */
function liftLegacyJournal(task: StoredTask): Omit<UnifiedTaskRecord, "reportPath"> {
	const assigner = typeof task.assigner === "string" ? task.assigner.trim() : "boss";
	return {
		taskId: task.taskId,
		target: task.target.trim(),
		assigner,
		assignerLabel: task.sender || assigner || "boss",
		...(typeof task.assignerDepartment === "string" ? { assignerDepartment: task.assignerDepartment.trim() } : {}),
		...(task.assignerGeneration !== undefined ? { assignerGeneration: task.assignerGeneration } : {}),
		text: task.text,
		state: "active",
		createdAt: task.acceptedAt,
		generation: task.generation,
		run: {
			...(task.sessionId ? { sessionId: task.sessionId } : {}),
			sender: task.sender,
			generation: task.generation,
			acceptedAt: task.acceptedAt,
			...(task.started ? { started: task.started } : {}),
			...(task.isolate !== undefined ? { isolate: task.isolate } : {}),
			...(task.worktreeId ? { worktreeId: task.worktreeId } : {}),
			...(task.readOnly ? { readOnly: true } : {}),
			...(task.contextMode ? { contextMode: task.contextMode } : {}),
			...(task.files?.length ? { files: task.files } : {}),
			...(task.writeScope?.length ? { writeScope: task.writeScope } : {}),
			...(task.reworkPrompt ? { reworkPrompt: task.reworkPrompt } : {}),
			...(task.reworkWorktree ? { reworkWorktree: task.reworkWorktree } : {}),
			...(task.priorReportKey ? { priorReportKey: task.priorReportKey } : {}),
		},
	};
}

/** Pool pseudo-target prefix (`pool:<name>`): addresses the queue, not a member (mirrors `isPoolTarget`). */
const POOL_TARGET_PREFIX_RE = /^pool:/i;

/**
 * Valid task `target` forms: the boss root, a safe member name, or a `pool:<safe name>` pseudo-target (queued pool rows).
 * Anything else (`"../evil"`, `"a b"`, `"pool:../evil"`) would either escape the members root or crash `reportFile`
 * with a raw `InvalidNameError` later in settlement/readTasks.
 */
function isValidLedgerTarget(target: string): boolean {
	if (target === "boss") return true;
	const pool = POOL_TARGET_PREFIX_RE.test(target) ? target.replace(POOL_TARGET_PREFIX_RE, "") : undefined;
	try {
		assertSafeName(pool !== undefined ? pool : target, pool !== undefined ? "pool name" : "member name");
		return true;
	} catch {
		return false;
	}
}

/**
 * Read result of the legacy package `assigned-tasks.json` (`{version:1,tasks:[{taskId,target,…}]}`).
 *
 * "No such file" and "file present but unreadable" must stay separate: the former is a normal first run, the latter is user data still on disk but unparsable,
 * and once treated as an empty package the next write deletes that legacy package outright (irreversibly).
 */
export type LegacyAssignedRead =
	| { status: "absent" }
	| { status: "parsed"; records: LegacyAssignedRecord[]; invalid: string[]; fingerprint: string }
	| { status: "broken"; reason: string; fingerprint: string };

/* Optional landing points for diagnostics and migration evidence when reading/writing the ledger (warnings go through the trailing `host.onWarning`). */
export interface LegacyLedgerFaultSink {
	onLegacyFault?: (message: string) => void;
	/**
  * Record-level illegal state inside the v1 legacy run snapshot `tasks.json`: skipped row by row for migration compatibility, with one diagnostic only.
	 *
  * Separate from `onLegacyFault`: the dedupe keys differ (main ledger vs legacy package), so the same event cannot swallow the other's warning;
  * and this diagnostic must never be treated as "the whole ledger is unreadable" (the other rows of the main ledger remain readable).
	 */
	onSnapshotFault?: (message: string) => void;
	/**
  * The legacy package parse result of this read (i.e. the return value of `readLegacyAssigned`).
	 *
  * The read-modify-write chain (`TaskStore.commitOnce`) uses it to pass "this map really came from one successful legacy merge" to the following
  * `writeTaskLedger`: at that point legacy records missing from the map have been **intentionally removed** (stopped/closed), so the legacy package may be cleaned up as merged;
  * without that credential a write still requires every legacy record to be in the main table, so a package that was never merged is not deleted.
	 */
	onLegacyRead?: (read: LegacyAssignedRead) => void;
}

/* Options of `writeTaskLedger`: carry the credential of the read that produced the map being written (see `LegacyLedgerFaultSink.onLegacyRead`). */
export interface TaskLedgerWriteOptions extends LegacyLedgerFaultSink {
	legacyRead?: LegacyAssignedRead;
 /* The migrated list read along with this ledger read. When omitted it is back-filled by re-reading the v2 header before writing, so migration evidence is never lost. */
	legacyMigrated?: readonly string[];
	/**
  * Credential-less orphans recovered by this read (see `TaskLedgerRead.legacyUnverified`): visible, but never usable as "already migrated" evidence.
  * When omitted it is back-filled from the v2 header's `legacyUnverified` before writing, avoiding the half-baked behaviour of "no evidence on the first write, evidence on the second".
	 */
	legacyUnverified?: readonly string[];
}

function sanitizeReviewVerdict(raw: unknown): TaskReviewVerdict | undefined {
	if (!isRecord(raw)) return undefined;
	const validStatus =
		raw.status === "accepted" ||
		raw.status === "changes_required" ||
		raw.status === "gaps_found" ||
		raw.status === "reviewed";
	if (
		!validStatus ||
		typeof raw.reviewer !== "string" ||
		!raw.reviewer.trim() ||
		typeof raw.reviewTaskId !== "string" ||
		!raw.reviewTaskId.trim() ||
		typeof raw.at !== "number" ||
		!Number.isFinite(raw.at) ||
		raw.at <= 0
	) {
		return undefined;
	}
	return {
		status: raw.status as ReviewVerdictStatus,
		reviewer: raw.reviewer.trim(),
		reviewerLabel: typeof raw.reviewerLabel === "string" && raw.reviewerLabel.trim() ? raw.reviewerLabel.trim() : raw.reviewer.trim(),
		...(typeof raw.reviewerGeneration === "number" && Number.isFinite(raw.reviewerGeneration) && raw.reviewerGeneration >= 1
			? { reviewerGeneration: Math.floor(raw.reviewerGeneration) }
			: {}),
		reviewTaskId: raw.reviewTaskId.trim(),
		...(typeof raw.forVersion === "number" && Number.isFinite(raw.forVersion) && raw.forVersion >= 1
			? { forVersion: Math.floor(raw.forVersion) }
			: {}),
		...(typeof raw.summary === "string" && raw.summary.trim() ? { summary: raw.summary.trim() } : {}),
		...(typeof raw.reportPath === "string" && raw.reportPath.trim() ? { reportPath: raw.reportPath.trim() } : {}),
		at: Math.floor(raw.at),
	};
}

/**
 * Parses the legacy package read-only: no migration and no deletion.
 *
 * A record-level fault (missing `taskId`/`target`) is not whole-package corruption: the main ledger still loads, and illegal entries go into `invalid` for diagnostics;
 * only "structure cannot be parsed at all" (0 bytes, broken JSON, top level not an object, version not 1, `tasks` not an array) makes it `broken`.
 */
export function readLegacyAssigned(paths: OrdonPaths): LegacyAssignedRead {
	const read = readRegularFileDetailedSync(paths.assignedTasks);
	if (!read.ok && read.reason === "missing") return { status: "absent" };
	if (!read.ok) {
		const reason =
			read.reason === "error"
				? `file read failed: ${(read.error as Error).message}`
				: read.reason === "fifo"
					? "file is not a regular file (FIFO)"
					: `file is not a regular file (${read.detail})`;
		return { status: "broken", reason, fingerprint: "" };
	}
	const bytes = read.bytes;
	const raw = bytes.toString("utf8");
 // The fingerprint is always "the bytes actually read this time": the write side relies on it to confirm the file on disk is still the same one before deleting the legacy package.
 // It must be byte-level (not a decoded string): a different byte sequence of invalid UTF-8 may decode to the same string, and a string fingerprint would defeat the gate.
	const fingerprint = createHash("sha256").update(bytes).digest("hex");
	if (raw.trim().length === 0) return { status: "broken", reason: "file exists but is 0 bytes; nothing to parse", fingerprint };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { status: "broken", reason: `JSON parse failed: ${(error as Error).message}`, fingerprint };
	}
	if (!isRecord(parsed)) return { status: "broken", reason: "top level is not an object", fingerprint };
	if (parsed.version !== 1) return { status: "broken", reason: `version is not 1 (read ${String(parsed.version)})`, fingerprint };
	if (!Array.isArray(parsed.tasks)) return { status: "broken", reason: "tasks is not an array", fingerprint };
	const records: LegacyAssignedRecord[] = [];
	const invalid: string[] = [];
	const seen = new Set<string>();
	for (const [index, entry] of parsed.tasks.entries()) {
		if (!isRecord(entry)) {
			invalid.push(`record #${index + 1} is not an object`);
			continue;
		}
		const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
		if (!taskId) {
			invalid.push(`record #${index + 1} is missing taskId`);
			continue;
		}
		try {
			assertSafeName(taskId, "task id");
		} catch (error) {
			invalid.push(`record #${index + 1} (taskId=${JSON.stringify(taskId)}) has invalid taskId: ${(error as Error).message}`);
			continue;
		}
		if (typeof entry.target !== "string" || !entry.target.trim()) {
			invalid.push(`record #${index + 1} (taskId=${taskId}) is missing target`);
			continue;
		}
		const rawTarget = entry.target.trim();
		if (!isValidLedgerTarget(rawTarget)) {
			invalid.push(
				`record #${index + 1} (taskId=${taskId}) has invalid target ${JSON.stringify(rawTarget)}: expected "boss", a safe member name, or "pool:<safe name>"`,
			);
			continue;
		}
  // The legacy package naturally allows a missing `state` (normalised to active during migration); an explicitly broken value is legal to reject for that one entry and goes into invalid rather than failing the whole package.
		if (entry.state !== undefined && !isTaskLedgerState(entry.state)) {
			invalid.push(`record #${index + 1} (taskId=${taskId}) has invalid state: ${String(entry.state)}`);
			continue;
		}
  // The package is kept for manual confirmation anyway: keep the first copy and name the collision, so the merge cannot overwrite one order with another.
		if (seen.has(taskId)) {
			invalid.push(`record #${index + 1} (taskId=${taskId}) duplicates the taskId of an earlier record`);
			continue;
		}
		seen.add(taskId);
		const record = { ...(entry as unknown as LegacyAssignedRecord), taskId, target: rawTarget };
		if (typeof entry.assigner === "string") record.assigner = entry.assigner.trim();
		else delete (record as Partial<LegacyAssignedRecord>).assigner;
		if (typeof entry.assignerDepartment === "string") record.assignerDepartment = entry.assignerDepartment.trim();
		else delete record.assignerDepartment;
		// Drop malformed optional fields at the legacy read boundary too, so one bad legacy row cannot carry a
		// non-string reportPath/lastReportText into the merged map and crash readTasks/updateTasks before the next write.
		for (const key of [
			"reportPath",
			"lastReportText",
			"taskFile",
			"worktreeBranch",
			"assignerLabel",
			"reviewOf",
			"title",
			"parentTaskId",
			"rootTaskId",
			"workflowId",
			"followUpOf",
			"findingRef",
			"goal",
			"lastReworkText",
			"worktreeId",
			"deliverablePath",
			"deliverableVerifySummary",
			"lastBlockerText",
		] as const) {
			if (Object.hasOwn(record, key) && typeof (record as Record<string, unknown>)[key] !== "string") {
				delete (record as Record<string, unknown>)[key];
			}
		}
		const legacyRecord = record as LegacyAssignedRecord & Record<string, unknown>;
		for (const key of [
			"parentTaskId",
			"rootTaskId",
			"workflowId",
			"followUpOf",
			"findingRef",
			"goal",
			"lastReworkText",
			"worktreeId",
			"deliverablePath",
			"deliverableVerifySummary",
			"lastBlockerText",
		] as const) {
			const value = legacyRecord[key];
			if (typeof value !== "string") continue;
			const trimmed = value.trim();
			if (trimmed) legacyRecord[key] = trimmed;
			else delete legacyRecord[key];
		}
		const normalizedTitle = normalizeTaskTitle(legacyRecord.title);
		if (normalizedTitle) legacyRecord.title = normalizedTitle;
		else delete legacyRecord.title;
		if (typeof legacyRecord.reviewOf === "string") legacyRecord.reviewOf = legacyRecord.reviewOf.trim();
		for (const key of ["reworkCount", "deliverableVersion"] as const) {
			const value = legacyRecord[key];
			if (typeof value === "number" && Number.isFinite(value) && value >= 1) legacyRecord[key] = Math.floor(value);
			else delete legacyRecord[key];
		}
		if (typeof legacyRecord.reviewOfVersion === "number" && Number.isFinite(legacyRecord.reviewOfVersion) && legacyRecord.reviewOfVersion >= 0) {
			legacyRecord.reviewOfVersion = Math.floor(legacyRecord.reviewOfVersion);
		} else {
			delete legacyRecord.reviewOfVersion;
		}
		if (typeof legacyRecord.lastBlockerAt === "number" && Number.isFinite(legacyRecord.lastBlockerAt) && legacyRecord.lastBlockerAt > 0) {
			legacyRecord.lastBlockerAt = Math.floor(legacyRecord.lastBlockerAt);
		} else {
			delete legacyRecord.lastBlockerAt;
		}
		const cleanVerdict = sanitizeReviewVerdict(legacyRecord.reviewVerdict);
		if (cleanVerdict) legacyRecord.reviewVerdict = cleanVerdict;
		else delete legacyRecord.reviewVerdict;
		if (typeof legacyRecord.board === "string" && legacyRecord.board.trim().length > 0) {
			legacyRecord.board = legacyRecord.board;
		} else {
			delete legacyRecord.board;
		}
		if (Array.isArray(legacyRecord.notes)) {
			const cleanNotes = legacyRecord.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (cleanNotes.length > 0) legacyRecord.notes = cleanNotes;
			else delete legacyRecord.notes;
		} else {
			delete legacyRecord.notes;
		}
		records.push(record);
	}
	return { status: "parsed", records, invalid, fingerprint };
}

function legacyChangedMessage(paths: OrdonPaths): string {
	return `legacy task ledger assigned-tasks.json changed after this read; the original file is kept and not cleaned up this time (the legacy package is only removed when its byte fingerprint still matches the one taken at read time): ${paths.assignedTasks}`;
}

/**
 * Set of taskIds from the closed/stopped task history (`task-history.jsonl`, including the file at the legacy location).
 *
 * It is independent evidence that "this row was migrated in and has already terminated": closeout/stop deletes the row from v2 and appends a history entry, yet the legacy package may still hold it.
 * A v2 header written by an older version has no `legacyMigrated`, so the first read after upgrading can only recognise already-terminated legacy rows through this history; otherwise they come back to life.
 * Evidence boundary: history is read only when orphan rows exist in the legacy package (not in the main table and never migrated in); only **terminal** states
 * `done`/`cancelled`/`stopped` count (same rule as `task-history.ts:isValidOutcome`); rows with a missing outcome or any other value
 * are never evidence (a live legacy order must not be hidden); broken rows are skipped. `taskId` is unique repo-wide and never recycled, and role/target play no part in the decision;
 * history is compacted to 500 lines, so very old closeouts that were trimmed cannot be recognised through it - such rows fall back to "never migrated" and are visible, only recovered, never hidden and never deleted from the legacy package.
 */
function settledTaskIds(paths: OrdonPaths): Set<string> {
	const ids = new Set<string>();
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const files = legacy === paths.taskHistory ? [paths.taskHistory] : [legacy, paths.taskHistory];
	for (const file of files) {
		const content = readRegularFileSync(file);
		if (content === undefined) continue;
  // A leading BOM (left by external editors or Windows tools) makes `JSON.parse` fail on the whole line, losing the only terminal evidence there is,
  // and the already-closed orphan comes straight back. Only the very first character of the file is stripped; not one byte of the other lines may change.
		const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line) as { taskId?: unknown; outcome?: unknown };
				if (!isRecord(row) || typeof row.taskId !== "string" || !row.taskId.trim()) continue;
    // Only terminal states count: an ordinary/non-terminal history row must not hide a live legacy order (same rule as `isValidOutcome` in `task-history.ts`).
				if (row.outcome !== "done" && row.outcome !== "cancelled" && row.outcome !== "stopped") continue;
				ids.add(row.taskId.trim());
			} catch {
    // Broken rows are skipped: the overall usability of the history does not depend on a single row.
			}
		}
	}
	return ids;
}

/* Re-reads the migrated list from the v2 header on disk (used by the write side to back-fill a missing credential; returns empty when unreadable/broken, without affecting the main path). */
function readMigratedHeader(paths: OrdonPaths): string[] {
	try {
		const text = readRegularFileSync(paths.tasks);
		if (text === undefined) return [];
		const raw = JSON.parse(text) as { legacyMigrated?: unknown };
		if (!isRecord(raw) || !Array.isArray(raw.legacyMigrated)) return [];
		return raw.legacyMigrated
			.filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim().length > 0)
			.map((taskId) => taskId.trim());
	} catch {
		return [];
	}
}

/* Re-reads the credential-less orphan list from the v2 header on disk (used by the write side to back-fill a missing credential; returns empty when unreadable/broken). */
function readUnverifiedHeader(paths: OrdonPaths): string[] {
	try {
		const text = readRegularFileSync(paths.tasks);
		if (text === undefined) return [];
		const raw = JSON.parse(text) as { legacyUnverified?: unknown };
		if (!isRecord(raw) || !Array.isArray(raw.legacyUnverified)) return [];
		return raw.legacyUnverified
			.filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim().length > 0)
			.map((taskId) => taskId.trim());
	} catch {
		return [];
	}
}

function legacyBrokenMessage(paths: OrdonPaths, reason: string): string {
	return `legacy task ledger assigned-tasks.json cannot be read (${reason}); the original file is kept and excluded from the merge; the main ledger tasks.json loads as usual: ${paths.assignedTasks}`;
}

function legacyUnmergedMessage(
	paths: OrdonPaths,
	invalid: readonly string[],
	unmerged: readonly string[],
	unproven: readonly string[] = [],
): string {
	const parts: string[] = [];
	if (invalid.length > 0) parts.push(`${invalid.length} invalid record(s) (${invalid.join("; ")})`);
	if (unmerged.length > 0) parts.push(`${unmerged.length} record(s) did not make it into the main ledger (${unmerged.join(", ")})`);
 // Illegal rows and credential-less orphans often live in the same legacy package: both problems must go into one single diagnostic, so "no migration evidence" is not swallowed by the illegal-row branch.
	if (unproven.length > 0) parts.push(`${unproven.length} record(s) have no migration evidence (${unproven.join(", ")}): re-added as visible but not recorded in the migrated list`);
	return `legacy task ledger assigned-tasks.json could not be fully merged (${parts.join("; ")}); the original file is kept for manual confirmation: ${paths.assignedTasks}`;
}

function legacyUnverifiedMessage(paths: OrdonPaths, unproven: readonly string[]): string {
	return `legacy task ledger assigned-tasks.json has ${unproven.length} record(s) without migration evidence (${unproven.join(", ")}): re-added as visible but not recorded in the migrated list; the legacy package is kept for manual confirmation: ${paths.assignedTasks}`;
}

function snapshotUnmergedMessage(paths: OrdonPaths, invalid: readonly string[]): string {
	return `legacy snapshot tasks.json (v1) has ${invalid.length} record(s) with an unusable legacy entry (${invalid.join("; ")}); migration compatibility skips those rows and loads the rest, and they will no longer be included when written as v2: ${paths.tasks}`;
}

function mergeLegacyAssigned(
	tasks: Map<string, UnifiedTaskRecord>,
	legacyTasks: readonly LegacyAssignedRecord[],
	tasksVersion: 0 | 1 | 2,
	path: string,
): void {
	for (const rec of legacyTasks) {
  // The legacy package (v1 `assigned-tasks.json`, the old `tasks.json` snapshot) naturally has no `state`: normalising it to `active` keeps the status block
  // and lists from treating it as an illegal state and hiding the whole entry. A file that carries a state outside the legal set is genuinely corrupt and must fail explicitly.
		const state = rec.state === undefined ? "active" : rec.state;
		if (!isTaskLedgerState(state)) {
			throw new TaskLedgerCorruptError(path, `legacy ledger record (taskId=${rec.taskId}) has invalid state: ${String(state)}`);
		}
		const existing = tasks.get(rec.taskId);
		if (!existing) {
			tasks.set(rec.taskId, { ...rec, state });
			continue;
		}
  // v2 tasks.json is already the single source of truth; a leftover legacy assigned-tasks.json must not overwrite newer state.
		if (tasksVersion === 2) continue;
		tasks.set(rec.taskId, {
			...rec,
			state,
			...(existing.generation !== undefined ? { generation: existing.generation } : {}),
			...(existing.run ? { run: existing.run } : {}),
		});
	}
}

/**
 * Reads the unified task ledger:
 * - supports `tasks.json` v2 (unified format) and v1 (old run snapshot);
 * - when a legacy `assigned-tasks.json` exists, it recovers **only rows that were never migrated in** (based on the v2 header's `legacyMigrated`);
 * `writeTaskLedger` cleans up the legacy file only after a write really succeeded and every legacy record has been migrated (a broken read keeps the bytes plus a diagnostic).
 */
export interface TaskLedgerRead {
	tasks: Map<string, UnifiedTaskRecord>;
 /* Legacy package ids already recorded as "migrated in" (only rows outside this list are recovered from the legacy package). */
	legacyMigrated: string[];
	/**
  * Orphan rows recovered by this read with no migration evidence at all (present in the legacy package, absent from the main table, and unrecognisable from the closeout history).
	 *
  * They still enter the main table and are visible, but they are not evidence of "migrated in": a write must not record them in `legacyMigrated`,
  * nor let them trigger legacy-package cleanup (the bytes of that package are the only basis for repairing such rows).
	 */
	legacyUnverified: string[];
}

export function readTaskLedgerState(paths: OrdonPaths, options: LegacyLedgerFaultSink = {}): TaskLedgerRead {
	const map = new Map<string, UnifiedTaskRecord>();
 // Migration fact: a work order that was migrated in and later deleted by closeout/stop must not come back just because the legacy package still holds it.
	const migrated = new Set<string>();
 // Recovered-but-unevidenced orphans: persisted in the v2 header's `legacyUnverified`, and never treated as evidence across restarts either.
	const unverified = new Set<string>();
	let tasksVersion: 0 | 1 | 2 = 0;

	let rawTasks: { version?: number; tasks?: unknown[]; legacyMigrated?: unknown[]; legacyUnverified?: unknown[] } | undefined;
	const read = readRegularFileDetailedSync(paths.tasks);
	// A missing file or a FIFO placeholder is an empty ledger; a directory/other special file or IO failure stays corruption.
	if (!read.ok && read.reason !== "missing" && read.reason !== "fifo") {
		const detail = read.reason === "error" ? (read.error as Error).message : `not a regular file (${read.detail})`;
		throw new TaskLedgerCorruptError(paths.tasks, `file read failed: ${detail}`);
	}
	const rawText = read.ok ? read.text : undefined;
	if (rawText !== undefined) {
		if (rawText.trim().length === 0) {
			throw new TaskLedgerCorruptError(paths.tasks, "file exists but is 0 bytes; nothing to parse");
		}
		try {
			rawTasks = JSON.parse(rawText) as { version?: number; tasks?: unknown[]; legacyMigrated?: unknown[] };
		} catch (error) {
			throw new TaskLedgerCorruptError(paths.tasks, `JSON parse failed: ${(error as Error).message}`);
		}
	}

	if (rawTasks !== undefined) {
		if (!isRecord(rawTasks) || (rawTasks.version !== 1 && rawTasks.version !== 2) || !Array.isArray(rawTasks.tasks)) {
			throw new TaskLedgerCorruptError(paths.tasks, "invalid top-level structure (version must be 1/2 and tasks must be an array)");
		}
		tasksVersion = rawTasks.version;
		if (rawTasks.version === 2 && Array.isArray(rawTasks.legacyMigrated)) {
			for (const taskId of rawTasks.legacyMigrated) {
				if (typeof taskId === "string" && taskId.trim()) migrated.add(taskId.trim());
			}
		}
		if (rawTasks.version === 2 && Array.isArray(rawTasks.legacyUnverified)) {
			for (const taskId of rawTasks.legacyUnverified) {
				if (typeof taskId === "string" && taskId.trim() && !migrated.has(taskId.trim())) unverified.add(taskId.trim());
			}
		}
		if (rawTasks.version === 2) {
			for (const [index, entry] of rawTasks.tasks.entries()) {
    // Missing fields must not `continue`: one record less in memory is one record permanently wiped from disk on the next write. Better the whole read fails,
    // so the user sees "which entry broke, original file untouched" and can repair it by hand before continuing.
				if (!isRecord(entry)) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is not an object`);
				}
				const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
				if (!taskId) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is missing taskId`);
				}
				try {
					assertSafeName(taskId, "task id");
				} catch (error) {
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`record #${index + 1} has invalid taskId ${JSON.stringify(taskId)}: ${(error as Error).message}`,
					);
				}
				if (typeof entry.target !== "string" || !entry.target.trim()) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} (taskId=${taskId}) is missing target`);
				}
				const rawTarget = entry.target.trim();
				if (!isValidLedgerTarget(rawTarget)) {
					// Fail closed like a missing target: an unsafe target would later crash settlement's `reportFile` with a
					// raw InvalidNameError, leaving the row permanently unclosable.
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`record #${index + 1} (taskId=${taskId}) has invalid target ${JSON.stringify(rawTarget)}: expected "boss", a safe member name, or "pool:<safe name>"`,
					);
				}
    // state is the hard basis for scheduling, lists and closeout: an explicitly illegal value (manual edit, old-version residue) makes this task
    // "disappear" from every view at once while `finish_task` cannot close it - a permanent zombie - so the whole read fails exactly like a missing taskId/target.
    // Rows migrated from the legacy package (v1 assigned-tasks.json) naturally have no state: a compatible default field, normalised to active.
				const state = entry.state === undefined ? "active" : entry.state;
				if (typeof state !== "string" || !state.trim() || !isTaskLedgerState(state)) {
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`record #${index + 1} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)} (allowed: ${TASK_LEDGER_STATES.join("/")})`,
					);
				}
				const rec = { ...(entry as unknown as UnifiedTaskRecord), state: state as TaskLifecycleState };
				// Member lookups (assignedTasksOf, finish_task authorization) match canonical names: trim surrounding blanks left by legacy data or manual edits.
				rec.target = entry.target.trim();
				if (typeof entry.assigner === "string") rec.assigner = entry.assigner.trim();
				else delete (rec as Partial<UnifiedTaskRecord>).assigner;
				// Optional/required string fields: malformed values from manual edits or old writers must not flow into
				// path or trim consumers (`resolve(root, 123)` TypeError, `lastReportText?.trim()` crash): drop them.
				for (const key of ["reportPath", "lastReportText", "taskFile", "worktreeBranch", "assignerLabel"] as const) {
					if (typeof entry[key] !== "string") delete (rec as Partial<UnifiedTaskRecord>)[key];
				}
				// Department routing/handover lookups match the canonical name: trim surrounding blanks left by legacy data or manual edits,
				// keeping absent (undefined) and explicit empty-string semantics intact.
				if (typeof entry.assignerDepartment === "string") {
					rec.assignerDepartment = entry.assignerDepartment.trim();
				} else {
					delete rec.assignerDepartment;
				}
    // A malformed brief/contract left by manual edits or an old version is not loaded into memory.
				if (entry.brief !== undefined) {
					const brief = toStoredBrief(entry.brief);
					if (brief) rec.brief = brief;
					else delete rec.brief;
				}
				if (typeof entry.goal === "string" && entry.goal.trim()) {
					rec.goal = entry.goal.trim();
				} else if (rec.brief?.goal) {
					rec.goal = rec.brief.goal;
				} else {
					delete rec.goal;
				}
				if (entry.contract !== undefined) {
					const contract = toTaskContract(entry.contract);
					if (contract) rec.contract = contract;
					else delete rec.contract;
				} else if (rec.brief) {
					const contract = toTaskContract(rec.brief);
					if (contract) rec.contract = contract;
					else delete rec.contract;
				} else {
					delete rec.contract;
				}
				if (entry.plan !== undefined) {
					const parsedPlan = normalizeStoredPlan(entry.plan);
					if (parsedPlan) rec.plan = parsedPlan;
					else delete rec.plan;
				}
				const normTitle = normalizeTaskTitle(entry.title);
				if (normTitle) rec.title = normTitle;
				else delete rec.title;
				if (typeof entry.parentTaskId === "string" && entry.parentTaskId.trim()) {
					rec.parentTaskId = entry.parentTaskId.trim();
				} else {
					delete rec.parentTaskId;
				}
				if (typeof entry.rootTaskId === "string" && entry.rootTaskId.trim()) {
					rec.rootTaskId = entry.rootTaskId.trim();
				} else {
					delete rec.rootTaskId;
				}
				const normDeps = normalizeTaskDependenciesLenient(entry.dependsOn);
				if (normDeps) rec.dependsOn = normDeps;
				else delete rec.dependsOn;
				if (entry.waitingDependency === true) {
					rec.waitingDependency = true;
				} else {
					delete rec.waitingDependency;
				}
				if (typeof entry.pool === "string" && entry.pool.trim()) {
					rec.pool = entry.pool.trim();
				} else {
					delete rec.pool;
				}
				if (entry.waitingPool === true) {
					rec.waitingPool = true;
				} else {
					delete rec.waitingPool;
				}
				if (Array.isArray(entry.excludeTargets)) {
					const cleanExcl = entry.excludeTargets
						.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
						.map((item) => item.trim());
					if (cleanExcl.length > 0) rec.excludeTargets = [...new Set(cleanExcl)];
					else delete rec.excludeTargets;
				} else {
					delete rec.excludeTargets;
				}
				if (typeof entry.pinnedMember === "string" && entry.pinnedMember.trim()) {
					rec.pinnedMember = entry.pinnedMember.trim();
				} else {
					delete rec.pinnedMember;
				}
				if (typeof entry.workflowId === "string" && entry.workflowId.trim()) {
					rec.workflowId = entry.workflowId.trim();
				} else {
					delete rec.workflowId;
				}
				if (typeof entry.workflowNodeId === "string" && entry.workflowNodeId.trim()) {
					rec.workflowNodeId = entry.workflowNodeId.trim();
				} else {
					delete rec.workflowNodeId;
				}
				if (entry.workflowNodeKind === "work" || entry.workflowNodeKind === "gate" || entry.workflowNodeKind === "eval") {
					rec.workflowNodeKind = entry.workflowNodeKind;
				} else {
					delete rec.workflowNodeKind;
				}
				if (entry.requireVerdict === true) {
					rec.requireVerdict = true;
				} else {
					delete rec.requireVerdict;
				}
				if (entry.independent === true) {
					rec.independent = true;
				} else {
					delete rec.independent;
				}
				if (isContextMode(entry.contextMode)) {
					rec.contextMode = entry.contextMode;
				} else {
					delete rec.contextMode;
				}
				const normDepBlock = normalizeDependencyBlockLenient(entry.dependencyBlock);
				if (normDepBlock) rec.dependencyBlock = normDepBlock;
				else delete rec.dependencyBlock;
				const normDispatchSpec = normalizeDispatchSpecLenient(entry.dispatchSpec);
				if (normDispatchSpec) rec.dispatchSpec = normDispatchSpec;
				else delete rec.dispatchSpec;
				if (typeof entry.mergedAt === "number" && Number.isFinite(entry.mergedAt) && entry.mergedAt > 0) {
					rec.mergedAt = Math.floor(entry.mergedAt);
				} else {
					delete rec.mergedAt;
				}
				if (typeof entry.droppedUnmergedAt === "number" && Number.isFinite(entry.droppedUnmergedAt) && entry.droppedUnmergedAt > 0) {
					rec.droppedUnmergedAt = Math.floor(entry.droppedUnmergedAt);
				} else {
					delete rec.droppedUnmergedAt;
				}
				if (typeof entry.lastReworkText === "string" && entry.lastReworkText.trim()) {
					rec.lastReworkText = entry.lastReworkText.trim();
				} else {
					delete rec.lastReworkText;
				}
				if (typeof entry.reworkCount === "number" && Number.isFinite(entry.reworkCount) && entry.reworkCount >= 1) {
					rec.reworkCount = Math.floor(entry.reworkCount);
				} else {
					delete rec.reworkCount;
				}
				if (typeof entry.stateRevision === "number" && Number.isFinite(entry.stateRevision) && entry.stateRevision >= 1) {
					rec.stateRevision = Math.floor(entry.stateRevision);
				} else {
					delete rec.stateRevision;
				}
				if (typeof entry.deliverableVersion === "number" && Number.isFinite(entry.deliverableVersion) && entry.deliverableVersion >= 1) {
					rec.deliverableVersion = Math.floor(entry.deliverableVersion);
				} else {
					delete rec.deliverableVersion;
				}
				if (typeof entry.deliverablePath === "string" && entry.deliverablePath.trim()) {
					rec.deliverablePath = entry.deliverablePath.trim();
				} else {
					delete rec.deliverablePath;
				}
				if (typeof entry.deliverableDigest === "string" && /^[0-9a-f]{64}$/.test(entry.deliverableDigest)) {
					rec.deliverableDigest = entry.deliverableDigest;
				} else {
					delete rec.deliverableDigest;
				}
				// Accept the boolean encodings an external writer (a script or a hand-edited ledger) may leave behind; anything else is dropped.
				if (typeof entry.deliverableFileHash === "string" && /^[0-9a-f]{64}$/.test(entry.deliverableFileHash)) {
					rec.deliverableFileHash = entry.deliverableFileHash;
				} else {
					delete rec.deliverableFileHash;
				}
				if (entry.deliverableReceiptPending === true || entry.deliverableReceiptPending === 1 || entry.deliverableReceiptPending === "true") {
					rec.deliverableReceiptPending = true;
				} else {
					delete rec.deliverableReceiptPending;
				}
				if (isRecord(entry.deliverableDiffStat)) {
					const files = entry.deliverableDiffStat.files;
					const added = entry.deliverableDiffStat.added;
					const deleted = entry.deliverableDiffStat.deleted;
					const binary = entry.deliverableDiffStat.binary;
					if (
						typeof files === "number" && Number.isFinite(files) && files >= 0 &&
						typeof added === "number" && Number.isFinite(added) && added >= 0 &&
						typeof deleted === "number" && Number.isFinite(deleted) && deleted >= 0
					) {
						let byCategory: DeliverableDiffCategoryStat[] | undefined;
						if (Array.isArray(entry.deliverableDiffStat.byCategory)) {
							const validCats = new Set<string>(WORKTREE_FILE_CATEGORIES);
							const parsed: DeliverableDiffCategoryStat[] = [];
							for (const rawCat of entry.deliverableDiffStat.byCategory) {
								if (!isRecord(rawCat)) continue;
								if (typeof rawCat.category !== "string" || !validCats.has(rawCat.category)) continue;
								if (
									typeof rawCat.files !== "number" || !Number.isFinite(rawCat.files) || rawCat.files <= 0 ||
									typeof rawCat.added !== "number" || !Number.isFinite(rawCat.added) || rawCat.added < 0 ||
									typeof rawCat.deleted !== "number" || !Number.isFinite(rawCat.deleted) || rawCat.deleted < 0
								) {
									continue;
								}
								parsed.push({
									category: rawCat.category as WorktreeFileCategory,
									files: Math.floor(rawCat.files),
									added: Math.floor(rawCat.added),
									deleted: Math.floor(rawCat.deleted),
									...(typeof rawCat.binary === "number" && Number.isFinite(rawCat.binary) && rawCat.binary > 0
										? { binary: Math.floor(rawCat.binary) }
										: {}),
								});
							}
							if (parsed.length > 0) byCategory = parsed;
						}
						rec.deliverableDiffStat = {
							files: Math.floor(files),
							added: Math.floor(added),
							deleted: Math.floor(deleted),
							...(typeof binary === "number" && Number.isFinite(binary) && binary > 0 ? { binary: Math.floor(binary) } : {}),
							...(byCategory ? { byCategory } : {}),
						};
					} else {
						delete rec.deliverableDiffStat;
					}
				} else {
					delete rec.deliverableDiffStat;
				}
				if (Array.isArray(entry.deliverableTouchedFiles)) {
					const touched = [...new Set(
						entry.deliverableTouchedFiles
							.filter((f): f is string => typeof f === "string")
							.map((f) => f.trim())
							.filter(Boolean),
					)].slice(0, 200);
					if (touched.length > 0) rec.deliverableTouchedFiles = touched;
					else delete rec.deliverableTouchedFiles;
				} else {
					delete rec.deliverableTouchedFiles;
				}
				if (typeof entry.deliverableVerifySummary === "string" && entry.deliverableVerifySummary.trim()) {
					rec.deliverableVerifySummary = entry.deliverableVerifySummary.trim();
				} else {
					delete rec.deliverableVerifySummary;
				}
				if (isRecord(entry.deliverableDecision) && typeof entry.deliverableDecision.summary === "string" && entry.deliverableDecision.summary.trim()) {
					const rawDec = entry.deliverableDecision;
					const summaryText = entry.deliverableDecision.summary.trim();
					const verification: DeliverableVerificationItem[] = [];
					if (Array.isArray(rawDec.verification)) {
						for (const item of rawDec.verification.slice(0, 6)) {
							if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
							const res = item.result === "failed" || item.result === "skipped" ? item.result : "passed";
							verification.push({
								name: item.name.trim(),
								result: res,
								...(typeof item.reproducedBeforeFix === "boolean" ? { reproducedBeforeFix: item.reproducedBeforeFix } : {}),
								...(typeof item.detail === "string" && item.detail.trim() ? { detail: item.detail.trim() } : {}),
							});
						}
					}
					const risks = Array.isArray(rawDec.risks)
						? rawDec.risks.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()).slice(0, 4)
						: [];
					const remainingIssues = Array.isArray(rawDec.remainingIssues)
						? rawDec.remainingIssues.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()).slice(0, 4)
						: [];
					const decVerdict = normalizeDeliverableVerdict(rawDec.verdict);
					rec.deliverableDecision = {
						summary: summaryText,
						...(decVerdict ? { verdict: decVerdict } : {}),
						...(typeof rawDec.rootCause === "string" && rawDec.rootCause.trim() ? { rootCause: rawDec.rootCause.trim() } : {}),
						...(typeof rawDec.changes === "string" && rawDec.changes.trim() ? { changes: rawDec.changes.trim() } : {}),
						...(verification.length > 0 ? { verification } : {}),
						...(typeof rawDec.verificationSummary === "string" && rawDec.verificationSummary.trim()
							? { verificationSummary: rawDec.verificationSummary.trim() }
							: {}),
						...(risks.length > 0 ? { risks } : {}),
						...(rawDec.noKnownRisks === true && risks.length === 0 ? { noKnownRisks: true } : {}),
						...(remainingIssues.length > 0 ? { remainingIssues } : {}),
					};
				} else {
					delete rec.deliverableDecision;
				}
				const parsedDeliverableVerdict = normalizeDeliverableVerdict(entry.deliverableVerdict);
				if (parsedDeliverableVerdict) {
					rec.deliverableVerdict = parsedDeliverableVerdict;
				} else {
					delete rec.deliverableVerdict;
				}
				if (typeof entry.lastBlockerText === "string" && entry.lastBlockerText.trim()) {
					rec.lastBlockerText = entry.lastBlockerText.trim();
				} else {
					delete rec.lastBlockerText;
				}
				if (typeof entry.lastBlockerAt === "number" && Number.isFinite(entry.lastBlockerAt) && entry.lastBlockerAt > 0) {
					rec.lastBlockerAt = Math.floor(entry.lastBlockerAt);
				} else {
					delete rec.lastBlockerAt;
				}
				if (typeof entry.reviewOf === "string" && entry.reviewOf.trim()) {
					rec.reviewOf = entry.reviewOf.trim();
				} else {
					delete rec.reviewOf;
				}
				if (typeof entry.reviewOfVersion === "number" && Number.isFinite(entry.reviewOfVersion) && entry.reviewOfVersion >= 0) {
					rec.reviewOfVersion = Math.floor(entry.reviewOfVersion);
				} else {
					delete rec.reviewOfVersion;
				}
				const cleanVerdict = sanitizeReviewVerdict(entry.reviewVerdict);
				if (cleanVerdict) rec.reviewVerdict = cleanVerdict;
				else delete rec.reviewVerdict;
				if (typeof entry.followUpOf === "string" && entry.followUpOf.trim()) {
					rec.followUpOf = entry.followUpOf.trim();
				} else {
					delete rec.followUpOf;
				}
				const normFindingRef = normalizeFindingRef(entry.findingRef);
				if (normFindingRef) rec.findingRef = normFindingRef;
				else delete rec.findingRef;
				const normDismissed = normalizeDismissedFindingsLenient(entry.dismissedFindings);
				if (normDismissed) rec.dismissedFindings = normDismissed;
				else delete rec.dismissedFindings;
				if (typeof entry.firstCheckPassed === "boolean") rec.firstCheckPassed = entry.firstCheckPassed;
				else delete rec.firstCheckPassed;
				if (typeof entry.worktreeId === "string" && entry.worktreeId.trim()) {
					rec.worktreeId = entry.worktreeId.trim();
				} else {
					delete rec.worktreeId;
				}
				if (typeof entry.worktreeStartCommit === "string" && entry.worktreeStartCommit.trim()) {
					rec.worktreeStartCommit = entry.worktreeStartCommit.trim();
				} else {
					delete rec.worktreeStartCommit;
				}
				const normPhaseTs = (val: unknown): number | undefined =>
					typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined;
				for (const field of [
					"dependenciesSatisfiedAt",
					"startedAt",
					"roundStartedAt",
					"pausedDurationMs",
					"lastProgressAt",
					"deliveredAt",
					"reviewStartedAt",
					"reviewFinishedAt",
				] as const) {
					const parsed = normPhaseTs(entry[field]);
					if (parsed !== undefined) rec[field] = parsed;
					else delete rec[field];
				}
				if (typeof entry.board === "string" && entry.board.trim().length > 0) {
					rec.board = entry.board;
				} else {
					delete rec.board;
				}
				if (Array.isArray(entry.notes)) {
					const cleanNotes = entry.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
					if (cleanNotes.length > 0) rec.notes = cleanNotes;
					else delete rec.notes;
				} else {
					delete rec.notes;
				}
    // One taskId is one work order. `Map.set` would keep the later entry and the earlier row would disappear from the next write onward,
				// so two entries under one id are corruption exactly like a missing target: fail the whole read and leave the bytes for manual repair.
				// Key on the trimmed id: `entry.taskId` itself may still carry surrounding blanks, and `" t-1 "` + `"t-1"` is the same work order.
				rec.taskId = taskId;
				if (map.has(rec.taskId)) {
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`record #${index + 1} (taskId=${taskId}) duplicates the taskId of an earlier record; loading both is impossible and one row would be silently dropped on the next write`,
					);
				}
				map.set(rec.taskId, rec);
			}
		} else {
   // v1 is the old run snapshot from before the unified ledger: contractually a record may have no `state` (defaults to `active`),
   // an explicit legal state (hand-written or written by an old tool during migration) is kept as-is; an illegal value is a manual edit or migration residue,
   // so it is skipped row by row for migration compatibility with one diagnostic instead of failing the whole file (the v2 main ledger stays strict, see the previous branch).
			const snapshotInvalid: string[] = [];
			for (const [index, entry] of rawTasks.tasks.entries()) {
				if (!isRecord(entry)) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is not an object`);
				}
				const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
				if (!taskId) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is missing taskId`);
				}
				try {
					assertSafeName(taskId, "task id");
				} catch (error) {
					// Same validation as the v2 branch, but v1 keeps its lenient migration contract: skip the malformed row with
					// a record-level diagnostic instead of failing the whole snapshot (an unsafe id would later make
					// readTasks/updateTasks throw a raw InvalidNameError from isTaskReportSettled).
					snapshotInvalid.push(
						`record #${index + 1} (taskId=${JSON.stringify(taskId)}) has invalid taskId: ${(error as Error).message}`,
					);
					continue;
				}
				if (typeof entry.target !== "string" || !entry.target.trim()) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} (taskId=${taskId}) is missing target`);
				}
				const rawTarget = entry.target.trim();
				if (!isValidLedgerTarget(rawTarget)) {
					// Lenient v1 migration contract: an unsafe target (which used to make reportFile throw a raw
					// InvalidNameError and abort the whole snapshot read) skips only this row with a diagnostic.
					snapshotInvalid.push(
						`record #${index + 1} (taskId=${taskId}) has invalid target ${JSON.stringify(rawTarget)}: expected "boss", a safe member name, or "pool:<safe name>"`,
					);
					continue;
				}
				const state = entry.state === undefined ? "active" : entry.state;
				if (typeof state !== "string" || !state.trim() || !isTaskLedgerState(state)) {
					snapshotInvalid.push(
						`record #${index + 1} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`,
					);
					continue;
				}
				let lifted: Omit<UnifiedTaskRecord, "reportPath">;
				let liftedReportPath: string;
				try {
					lifted = liftLegacyJournal(entry as unknown as StoredTask);
					// The report path is resolved per row (and only here) so one escaped member directory cannot take the snapshot read down.
					// Read/write distinction: this is the *read* side (v1 snapshot load), so an escape skips the row with one
					// diagnostic; the v2 write path keeps calling `reportFile` strictly and still refuses an escaped member.
					liftedReportPath = POOL_TARGET_PREFIX_RE.test(lifted.target)
						? reportFile(paths, taskId)
						: reportFile(paths, taskId, lifted.target, lifted.generation);
				} catch (error) {
					if (error instanceof MemberPathEscapeError || error instanceof SessionFileEscapeError) {
						snapshotInvalid.push(`record #${index + 1} (taskId=${taskId}) ${error.message}`);
						continue;
					}
					throw error;
				}
				const liftedTaskId = taskId;
				if (map.has(liftedTaskId)) {
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`legacy snapshot record #${index + 1} (taskId=${liftedTaskId}) duplicates the taskId of an earlier record; loading both is impossible and one row would be silently dropped on the next write`,
					);
				}
				map.set(liftedTaskId, { ...lifted, taskId: liftedTaskId, reportPath: liftedReportPath, state: state as TaskLifecycleState });
			}
			if (snapshotInvalid.length > 0) options.onSnapshotFault?.(snapshotUnmergedMessage(paths, snapshotInvalid));
		}
	}

 // A broken legacy package or an illegal record must not block the main ledger: the parsed part is returned as usual with a readable diagnostic (the caller dedupes so one broken file is reported once).
	const legacy = readLegacyAssigned(paths);
	options.onLegacyRead?.(legacy);
	if (legacy.status === "parsed") {
  // First read after upgrading (a v2 header written by an old version has no `legacyMigrated`): rows already closed/stopped and deleted from v2
  // can only be recognised as "migrated in and terminated" through the closeout history (independent evidence that survives restarts); without it they resurrect on the first read.
  // History is read only when orphan rows exist: without orphans that file is never touched.
		const orphans = legacy.records.filter((rec) => !map.has(rec.taskId) && !migrated.has(rec.taskId));
		if (orphans.length > 0) {
			const settled = settledTaskIds(paths);
   // When the main ledger is not v2 at all (file absent or still the v1 legacy snapshot), the legacy package is the only source of truth: there is no v2 header's
   // migrated list whatsoever, so these rows **cannot** have been migrated into v2 yet, and merging them is itself the migration, so they may be recorded directly
   // (otherwise a normally upgraded legacy package could never be cleaned up).
   // Conversely, once a v2 ledger exists (even an empty one) whether the legacy rows were migrated cannot be determined, so the conservative "no migration evidence" rule applies.
			const firstMigration = tasksVersion !== 2;
			for (const rec of orphans) {
				if (settled.has(rec.taskId)) {
					migrated.add(rec.taskId);
					unverified.delete(rec.taskId);
				} else if (!firstMigration) {
     // No migration evidence: recovered as visible as usual (P3 keeps the status quo), but not stamped - a stamp would remove the legacy package's repair basis.
     // The first migration is not in this case: those rows are recorded by the "every parsable legacy row counts as recorded" rule below.
					unverified.add(rec.taskId);
				}
			}
		}
  // Authority boundary: this row is gone from the v2 table but was already migrated in (`migrated`) - it was intentionally removed by closeout/stop,
  // so the retained legacy package must not resurrect it; the legacy package only recovers rows that were never migrated in. Rows already in the main table are handled by mergeLegacyAssigned's version rules as before.
		const pending = legacy.records.filter((rec) => map.has(rec.taskId) || !migrated.has(rec.taskId));
		mergeLegacyAssigned(map, pending, tasksVersion, paths.assignedTasks);
  // Every parsable legacy row seen this time counts as "recorded": neither the merged ones nor those overwritten by the v2 source of truth will migrate a second time.
  // Credential-less orphans excepted: they were only recovered as visible and never proven "migrated in", so the write side must not use them as evidence.
		for (const rec of legacy.records) {
			if (unverified.has(rec.taskId)) continue;
			migrated.add(rec.taskId);
		}
		if (legacy.invalid.length > 0) {
   // A mixed legacy package (illegal rows + credential-less orphans) reports one diagnostic, but both problems must be named:
   // otherwise the user fixes what "illegal record" says, reads again and only then discovers the orphans whose repair basis was lost/never stamped - a wasted round.
			const unproven = legacy.records.map((rec) => rec.taskId).filter((taskId) => unverified.has(taskId));
			options.onLegacyFault?.(legacyUnmergedMessage(paths, legacy.invalid, [], unproven));
		}
	} else if (legacy.status === "broken") {
		options.onLegacyFault?.(legacyBrokenMessage(paths, legacy.reason));
	}

 // The body comes from `task.text`; `currentTask`/`get_task`/TUI summaries all run `extractTaskGoal` on it (string slicing).
 // A record with a missing field or a non-string value must not flow out carrying the original value: one unguarded place throws a TypeError and the whole view/entry crashes.
	for (const [taskId, rec] of map) {
		if (typeof rec.text === "string") continue;
		map.set(taskId, { ...rec, text: normalizeLedgerText(rec.text) });
	}

	return { tasks: map, legacyMigrated: [...migrated], legacyUnverified: [...unverified] };
}

interface LedgerChangeTracker {
	/** Set by every write observed through the tracked view (and by `markDirty`). */
	dirty: boolean;
	/** tracked object -> proxy: one record always maps to the same proxy inside a callback, so `get` twice yields the same `===` value. */
	proxies: WeakMap<object, object>;
	/** proxy -> raw target: values written back through the view are stored as plain data, never as a proxy. */
	targets: WeakMap<object, object>;
}

function isTrackableObject(value: unknown): value is object {
	return typeof value === "object" && value !== null;
}

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Recursively unwrap any `trackObject` proxies produced for this `tracker` — both direct proxies (`rec`, `rec.plan`)
 * and nested proxies captured by shallow spreads (`{ ...rec }`, `[...rec.notes]`). Non-proxy plain values take a
 * zero-allocation fast path and return unchanged.
 */
function untrackValue<T>(value: T, tracker: LedgerChangeTracker, seen?: Map<object, unknown>): T {
	if (!isTrackableObject(value)) return value;
	const raw = tracker.targets.get(value);
	if (raw !== undefined) return raw as T;
	if (seen?.has(value)) return seen.get(value) as T;
	if (Array.isArray(value)) {
		const nextSeen = seen ?? new Map<object, unknown>();
		let copy: unknown[] | undefined;
		for (let i = 0; i < value.length; i += 1) {
			const item = value[i];
			const unwrapped = untrackValue(item, tracker, nextSeen);
			if (copy) {
				copy[i] = unwrapped;
			} else if (unwrapped !== item) {
				copy = value.slice(0, i);
				nextSeen.set(value, copy);
				copy[i] = unwrapped;
			}
		}
		return (copy ?? value) as T;
	}
	if (isPlainObject(value)) {
		const nextSeen = seen ?? new Map<object, unknown>();
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		let copy: Record<string, unknown> | undefined;
		for (let i = 0; i < keys.length; i += 1) {
			const key = keys[i]!;
			const prop = record[key];
			const unwrapped = untrackValue(prop, tracker, nextSeen);
			if (copy) {
				copy[key] = unwrapped;
			} else if (unwrapped !== prop) {
				copy = Object.getPrototypeOf(value) === null ? (Object.create(null) as Record<string, unknown>) : {};
				nextSeen.set(value, copy);
				for (let j = 0; j < i; j += 1) {
					const prevKey = keys[j]!;
					copy[prevKey] = record[prevKey];
				}
				copy[key] = unwrapped;
			}
		}
		return (copy ?? value) as T;
	}
	return value;
}

/**
 * Tracked view of one record (nested objects and arrays are wrapped lazily on access, so `rec.run.sender = x` or `rec.notes.push(x)` is seen too).
 *
 * The wrapper exists only for the duration of a `TaskStore.mutate` callback: every write (`set`/`defineProperty`/array mutations/`tasks.set`)
 * and every callback return value is recursively unwrapped through `untrackValue`, so no proxy ever lands in disk files, in-memory ledger
 * records, `afterWrite`, or `mutation.value` (even when a callback shallow-spreads `{ ...rec }` or returns `rec.plan`).
 *
 * Known limit of a proxy: it is not `structuredClone`-able (the clone algorithm rejects proxies). Never assign a tracked object to an outer
 * closure variable — return values from the `mutate` callback so `commitOnce` unwraps them automatically.
 */
function trackObject<T extends object>(target: T, tracker: LedgerChangeTracker): T {
	const tracked = tracker.proxies.get(target);
	if (tracked) return tracked as T;
	const proxy = new Proxy(target, {
		get(source, key) {
			const value = Reflect.get(source, key, source);
			if (typeof value === "function") {
				/* Methods run against the tracked view: `push`/`sort`/`splice` on a nested array still trip the write traps. */
				return (...args: unknown[]) => Reflect.apply(value, proxy, args.map((arg) => untrackValue(arg, tracker)));
			}
			return isTrackableObject(value) ? trackObject(value, tracker) : value;
		},
		/* A write through the view is exactly what used to be discovered by comparing the serialized ledger before/after: now it is the trigger itself. */
		set(source, key, value) {
			tracker.dirty = true;
			return Reflect.set(source, key, untrackValue(value, tracker), source);
		},
		defineProperty(source, key, descriptor) {
			tracker.dirty = true;
			const next = "value" in descriptor ? { ...descriptor, value: untrackValue(descriptor.value, tracker) } : descriptor;
			return Reflect.defineProperty(source, key, next);
		},
		deleteProperty(source, key) {
			tracker.dirty = true;
			return Reflect.deleteProperty(source, key);
		},
	});
	tracker.proxies.set(target, proxy);
	tracker.targets.set(proxy, target);
	return proxy;
}

function* trackedRecords(values: IterableIterator<UnifiedTaskRecord>, tracker: LedgerChangeTracker): IterableIterator<UnifiedTaskRecord> {
	for (const record of values) yield trackObject(record, tracker);
}

function* trackedEntries(
	entries: IterableIterator<[string, UnifiedTaskRecord]>,
	tracker: LedgerChangeTracker,
): IterableIterator<[string, UnifiedTaskRecord]> {
	for (const [taskId, record] of entries) yield [taskId, trackObject(record, tracker)];
}

/**
 * Tracked view of the freshly parsed ledger map for one `mutate` callback: `get`/`values`/`entries`/`for...of`/`forEach` hand out tracked
 * records, and `set`/`delete`/`clear` store raw values.
 *
 * Completeness of this safety net (why the old full-ledger `JSON.stringify` comparison could go): `commitOnce` re-parses `tasks.json`
 * on every mutation, so the *only* objects that can be written back to disk are the ones reachable from this map - every route to them
 * is a callback handle listed above, and a reference captured in an earlier commit points at an older parse, not at this map.
 */
function trackLedgerMap(
	disk: Map<string, UnifiedTaskRecord>,
	tracker: LedgerChangeTracker,
): Map<string, UnifiedTaskRecord> {
	const asRecord = (record: UnifiedTaskRecord): UnifiedTaskRecord => trackObject(record, tracker);
	const proxy: Map<string, UnifiedTaskRecord> = new Proxy(disk, {
		get(source, key) {
			switch (key) {
				case "size":
					return source.size;
				case "has":
					return (taskId: string) => source.has(taskId);
				case "keys":
					return () => source.keys();
				case "get":
					return (taskId: string) => {
						const record = source.get(taskId);
						return record === undefined ? undefined : asRecord(record);
					};
				case "set":
					return (taskId: string, record: UnifiedTaskRecord) => {
						tracker.dirty = true;
						source.set(taskId, untrackValue(record, tracker) as UnifiedTaskRecord);
						return proxy;
					};
				case "delete":
					return (taskId: string) => {
						tracker.dirty = true;
						return source.delete(taskId);
					};
				case "clear":
					return () => {
						tracker.dirty = true;
						source.clear();
					};
				case "values":
					return () => trackedRecords(source.values(), tracker);
				case "entries":
				case Symbol.iterator:
					return () => trackedEntries(source.entries(), tracker);
				case "forEach":
					return (
						visit: (record: UnifiedTaskRecord, taskId: string, map: Map<string, UnifiedTaskRecord>) => void,
						thisArg?: unknown,
					) => {
						source.forEach((record, taskId) => visit.call(thisArg, asRecord(record), taskId, proxy));
					};
				default: {
					const value = Reflect.get(source, key, source);
					return typeof value === "function" ? value.bind(source) : value;
				}
			}
		},
	});
	return proxy;
}

/* Entry point for callers that only need the task table (the migrated legacy list is back-read/passed through on demand by the write side, see `TaskLedgerWriteOptions.legacyMigrated`). */
export function readTaskLedger(paths: OrdonPaths, options: LegacyLedgerFaultSink = {}): Map<string, UnifiedTaskRecord> {
	return readTaskLedgerState(paths, options).tasks;
}

/** Redact free-text contract fields while leaving structural/path fields (`files`/`writeScope`/ids) untouched. */
export function redactTaskBriefText<T extends object>(brief: T): T {
	const record = brief as Record<string, unknown>;
	let changed = false;
	const next: Record<string, unknown> = { ...record };
	const redactKey = (key: string): void => {
		const value = record[key];
		if (typeof value !== "string") return;
		const redacted = redactCommandSecrets(value);
		if (redacted !== value) {
			next[key] = redacted;
			changed = true;
		}
	};
	for (const key of ["title", "goal", "context", "verify"]) redactKey(key);
	const boundaries = record.boundaries;
	if (typeof boundaries === "string") {
		const redacted = redactCommandSecrets(boundaries);
		if (redacted !== boundaries) {
			next.boundaries = redacted;
			changed = true;
		}
	} else if (Array.isArray(boundaries)) {
		let listChanged = false;
		const redactedList = boundaries.map((item) => {
			if (typeof item !== "string") return item;
			const redacted = redactCommandSecrets(item);
			if (redacted !== item) listChanged = true;
			return redacted;
		});
		if (listChanged) {
			next.boundaries = redactedList;
			changed = true;
		}
	}
	return (changed ? next : record) as T;
}

const TASK_BODY_STRUCTURAL_LINE_RE = /^- (?:files|writeScope):[ \t]+(.+)$/;
const TASK_BODY_CONTRACT_FIELD_RE = /^- (files|writeScope|context|boundaries|verify):/;
const TASK_BODY_CONTRACT_FIELD_ORDER: Record<string, number> = {
	files: 0,
	writeScope: 1,
	context: 2,
	boundaries: 3,
	verify: 4,
};
/** Linear-time validator for comma-separated structural path lists (`[dir:|file:]<path>[ [symbols: ...]]`). */
function isStructuralTaskPathList(value: string): boolean {
	let i = 0;
	const n = value.length;
	if (n === 0) return false;
	for (;;) {
		if (value.startsWith("dir:", i)) i += 4;
		else if (value.startsWith("file:", i)) i += 5;
		const pathStart = i;
		while (i < n) {
			const ch = value[i]!;
			if (ch === "," || /\s/.test(ch)) break;
			i += 1;
		}
		if (i === pathStart) return false;
		if (value.startsWith(" [symbols: ", i)) {
			const symStart = i + 11;
			const closeIdx = value.indexOf("]", symStart);
			if (closeIdx <= symStart) return false;
			i = closeIdx + 1;
		}
		if (i === n) return true;
		if (!value.startsWith(", ", i)) return false;
		i += 2;
	}
}
const TASK_BODY_PATH_CREDENTIAL_ASSIGNMENT_RE =
	/(^|[\s,])((?:dir:|file:)?[^\s,]*\/[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PGPASS|PASS|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE|SESSION[-_]?ID|MYSQL[-_]?PWD)[A-Za-z0-9_.-]*=[^\s,]*[/.*][^\s,]*)/gi;

function trailingContractBlockStart(lines: readonly string[]): number {
	let maxFieldIndex = Number.POSITIVE_INFINITY;
	let start = lines.length;
	for (let i = lines.length - 1; i >= 0; i--) {
		const match = TASK_BODY_CONTRACT_FIELD_RE.exec(lines[i]!);
		if (!match) continue;
		const fieldIndex = TASK_BODY_CONTRACT_FIELD_ORDER[match[1]!]!;
		if (fieldIndex >= maxFieldIndex) break;
		maxFieldIndex = fieldIndex;
		start = i;
		if (fieldIndex === 0) break;
	}
	return start;
}

function isSafeStructuralTaskLine(line: string): boolean {
	const match = TASK_BODY_STRUCTURAL_LINE_RE.exec(line);
	if (!match) return false;
	const value = match[1]!.trim();
	if (!value || !isStructuralTaskPathList(value)) return false;
	const masked = value.replace(TASK_BODY_PATH_CREDENTIAL_ASSIGNMENT_RE, (matched, lead: string, token: string) =>
		isSafePathCredentialAssignment(token) ? `${lead}__SAFE_PATH__` : matched,
	);
	return redactCommandSecrets(masked) === masked;
}

/**
 * True only when a credential-looking `path/KEY=value` token is a genuine relative path assignment
 * (`src/token=root/file.ts`, `src/token=root/`), never a secret value that merely contains `/`, `.` or `*`.
 */
function isSafePathCredentialAssignment(token: string): boolean {
	const eq = token.indexOf("=");
	if (eq <= 0) return false;
	const keyPart = token.slice(0, eq);
	const value = token.slice(eq + 1);
	if (!keyPart || !value) return false;
	if (!value.includes("/")) return false;
	if (value.includes("://") || value.includes("@")) return false;
	// Dotted-token form (JWT/secret-like dot segments without a path shape) is never exempt.
	if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(value)) return false;
	if (value.startsWith("/") || value.startsWith("~") || value.startsWith(".")) return false;
	if (!/^[A-Za-z0-9._~+-]+(?:\/[A-Za-z0-9._~+-]*)*$/.test(value)) return false;
	const segments = value.replace(/\/+$/, "").split("/");
	if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false;
	// Only the final segment may carry an extension dot; dotted directory tokens look like secret values, not paths.
	if (segments.slice(0, -1).some((segment) => segment.includes("."))) return false;
	if (segments[segments.length - 1]!.split(".").length > 2) return false;
	return true;
}

const MAX_REDACT_TASK_TEXT_CACHE_ENTRIES = 1_024;
const MAX_REDACT_TASK_TEXT_CHARS = 32_768;
const redactTaskTextCache = new Map<string, string>();

function rememberRedactedTaskText(key: string, value: string): void {
	if (!key || key.length > MAX_REDACT_TASK_TEXT_CHARS) return;
	redactTaskTextCache.delete(key);
	redactTaskTextCache.set(key, value);
	while (redactTaskTextCache.size > MAX_REDACT_TASK_TEXT_CACHE_ENTRIES) {
		const oldest = redactTaskTextCache.keys().next().value;
		if (oldest === undefined) break;
		redactTaskTextCache.delete(oldest);
	}
}

/** Redact free-text task body lines while preserving only validated `files`/`writeScope` lines in the trailing contract block. */
export function redactTaskText(text: string): string {
	if (!text) return text;
	if (text.length <= MAX_REDACT_TASK_TEXT_CHARS) {
		const cached = redactTaskTextCache.get(text);
		if (cached !== undefined) {
			redactTaskTextCache.delete(text);
			redactTaskTextCache.set(text, cached);
			return cached;
		}
	}
	const lines = text.split("\n");
	const tailStart = trailingContractBlockStart(lines);
	let changed = false;
	const out = lines.map((line, index) => {
		if (index >= tailStart && isSafeStructuralTaskLine(line)) return line;
		const redacted = redactCommandSecrets(line);
		if (redacted !== line) changed = true;
		return redacted;
	});
	const result = changed ? out.join("\n") : text;
	if (text.length <= MAX_REDACT_TASK_TEXT_CHARS) {
		rememberRedactedTaskText(text, result);
		if (result !== text && result.length <= MAX_REDACT_TASK_TEXT_CHARS) {
			rememberRedactedTaskText(result, result);
		}
	}
	return result;
}

function redactTaskRecordForDisk(rec: UnifiedTaskRecord): UnifiedTaskRecord {
	let next: UnifiedTaskRecord | undefined;
	const writable = (): UnifiedTaskRecord => {
		next ??= { ...rec };
		return next;
	};
	const redactTop = (key: "text" | "goal" | "title" | "lastReportText" | "lastReworkText" | "lastBlockerText" | "deliverableVerifySummary"): void => {
		const value = rec[key];
		if (typeof value !== "string") return;
		const redacted = key === "text" ? redactTaskText(value) : redactCommandSecrets(value);
		if (redacted !== value) writable()[key] = redacted;
	};
	for (const key of ["text", "goal", "title", "lastReportText", "lastReworkText", "lastBlockerText", "deliverableVerifySummary"] as const) {
		redactTop(key);
	}
	if (rec.contract) {
		const contract = redactTaskBriefText(rec.contract);
		if (contract !== rec.contract) writable().contract = contract;
	}
	if (rec.brief) {
		const brief = redactTaskBriefText(rec.brief);
		if (brief !== rec.brief) writable().brief = brief;
	}
	if (typeof rec.board === "string") {
		const redactedBoard = redactCommandSecrets(rec.board);
		if (redactedBoard !== rec.board) writable().board = redactedBoard;
	}
	const originalNotes = rec.notes;
	if (originalNotes) {
		const notes = originalNotes.map((note) => redactCommandSecrets(note));
		if (notes.some((note, i) => note !== originalNotes[i])) writable().notes = notes;
	}
	if (rec.deliverableDecision) {
		const d = rec.deliverableDecision;
		const decision: DeliverableDecisionBrief = {
			...d,
			summary: redactCommandSecrets(d.summary),
			...(d.rootCause !== undefined ? { rootCause: redactCommandSecrets(d.rootCause) } : {}),
			...(d.changes !== undefined ? { changes: redactCommandSecrets(d.changes) } : {}),
			...(d.verificationSummary !== undefined ? { verificationSummary: redactCommandSecrets(d.verificationSummary) } : {}),
			...(d.verification
				? {
						verification: d.verification.map((item) => ({
							...item,
							name: redactCommandSecrets(item.name),
							...(item.detail !== undefined ? { detail: redactCommandSecrets(item.detail) } : {}),
						})),
					}
				: {}),
			...(d.risks ? { risks: d.risks.map((risk) => redactCommandSecrets(risk)) } : {}),
			...(d.remainingIssues ? { remainingIssues: d.remainingIssues.map((issue) => redactCommandSecrets(issue)) } : {}),
		};
		if (JSON.stringify(decision) !== JSON.stringify(d)) writable().deliverableDecision = decision;
	}
	if (rec.reviewVerdict?.summary !== undefined) {
		const summary = redactCommandSecrets(rec.reviewVerdict.summary);
		if (summary !== rec.reviewVerdict.summary) writable().reviewVerdict = { ...rec.reviewVerdict, summary };
	}
	if (rec.dismissedFindings?.length) {
		let changed = false;
		const findings = rec.dismissedFindings.map((finding) => {
			const reason = redactCommandSecrets(finding.reason);
			if (reason !== finding.reason) {
				changed = true;
				return { ...finding, reason };
			}
			return finding;
		});
		if (changed) writable().dismissedFindings = findings;
	}
	if (rec.plan) {
		const note = rec.plan.note === undefined ? undefined : redactCommandSecrets(rec.plan.note);
		let changed = note !== undefined && note !== rec.plan.note;
		const steps = rec.plan.steps.map((step) => {
			const title = redactCommandSecrets(step.title);
			if (title !== step.title) {
				changed = true;
				return { ...step, title };
			}
			return step;
		});
		if (changed) {
			writable().plan = {
				...rec.plan,
				...(note !== undefined ? { note } : {}),
				steps,
			};
		}
	}
	if (rec.run?.reworkPrompt !== undefined) {
		const reworkPrompt = redactCommandSecrets(rec.run.reworkPrompt);
		if (reworkPrompt !== rec.run.reworkPrompt) writable().run = { ...rec.run, reworkPrompt };
	}
	if (rec.dependencyBlock) {
		const reason = redactCommandSecrets(rec.dependencyBlock.reason);
		if (reason !== rec.dependencyBlock.reason) {
			writable().dependencyBlock = { ...rec.dependencyBlock, reason };
		}
	}
	return next ?? rec;
}

/**
 * Atomically writes the unified task ledger to `tasks.json` (v2, including the migrated list), and cleans up the legacy `assigned-tasks.json` only after
 * **confirming the legacy package was parsed successfully and every record has been migrated**.
 *
 * Deletion is irreversible: on a broken read, a version mismatch or an illegal record the bytes are always kept and a diagnostic is reported -
 * "parse failed => delete as empty" would make the user's legacy work orders vanish for good without anyone noticing.
 * "Fully merged" decision: with the credential of this read (`options.legacyRead`, i.e. this map is exactly what that legacy read produced),
 * records missing from the map after the legacy merge can only have been intentionally removed (stopped/closed), so cleanup may proceed;
 * without that credential (the caller brought its own map) every legacy record must be in the main table, otherwise the legacy package is kept.
 * Credential-less orphans (`options.legacyUnverified`, rows recovered as visible by this read and never proven "migrated in") are neither evidence
 * nor a reason to delete: while they remain in the legacy package the package is kept (that is the only repair basis) and the list is not stamped.
 * Before deleting, the legacy package's byte fingerprint is checked against the one seen at read time: a package changed by someone else after the read is always kept.
 */
export function writeTaskLedger(
	paths: OrdonPaths,
	tasks: ReadonlyMap<string, UnifiedTaskRecord>,
	options: TaskLedgerWriteOptions = {},
): void {
	const legacy = options.legacyRead ?? readLegacyAssigned(paths);
 // The migrated list is persistent evidence: when omitted it is back-filled from the v2 header on disk, so no caller can lose it (losing it resurrects closed work orders).
	const priorMigrated = new Set(options.legacyMigrated ?? readMigratedHeader(paths));
 // The credential-less orphan list is persisted the same way: they were never proven "migrated in", so the write side may neither stamp them nor delete the legacy package on their strength.
	const unverified = new Set(options.legacyUnverified ?? readUnverifiedHeader(paths));
	for (const taskId of priorMigrated) unverified.delete(taskId);
	const evidence = new Set(priorMigrated);
	if (legacy.status === "parsed") {
  // The marker is persistent evidence of "migrated in" and accepts only two sources: the credential of this read (this map is exactly what that legacy read produced),
  // or the row really being in the main table already (merged/in v2). Otherwise the first write would stamp rows that were never merged as "migrated",
  // the next reads on both sides would hide them, and one more write would delete the original package (losing live work). Credential-less orphans are neither:
  // they are in the main table only because this read recovered them as visible, so using them as evidence is self-proof.
		for (const rec of legacy.records) {
			if (unverified.has(rec.taskId)) continue;
			if (options.legacyRead || tasks.has(rec.taskId)) evidence.add(rec.taskId);
		}
	}
 // An unreadable legacy package leaves the list as-is rather than writing forged evidence.
	writeJsonAtomic(paths.tasks, {
		version: 2,
		tasks: [...tasks.values()].map(redactTaskRecordForDisk),
		...(evidence.size > 0 ? { legacyMigrated: [...evidence].sort() } : {}),
		...(unverified.size > 0 ? { legacyUnverified: [...unverified].sort() } : {}),
	});
	if (legacy.status === "absent") return;
	if (legacy.status === "broken") {
		options.onLegacyFault?.(legacyBrokenMessage(paths, legacy.reason));
		return;
	}
 // Credential-less orphans are not proven migrated: the legacy package's bytes are their only repair basis, so they are always kept (list not stamped, header not extended).
 // They are computed up front together with illegal rows, and both problems go into the same diagnostic (otherwise the illegal-row branch's return swallows "no migration evidence").
	const unproven = legacy.records.map((rec) => rec.taskId).filter((taskId) => unverified.has(taskId));
	if (legacy.invalid.length > 0) {
		options.onLegacyFault?.(legacyUnmergedMessage(paths, legacy.invalid, [], unproven));
		return;
	}
	if (unproven.length > 0) {
		options.onLegacyFault?.(legacyUnverifiedMessage(paths, unproven));
		return;
	}
	if (!options.legacyRead) {
  // No read credential = this map did not come from reading the legacy package now: any legacy record missing from the main table means the merge never happened, and deleting it loses live work.
  // A legacy row already in the list can only be absent from the main table because it was intentionally deleted; only a row that was never migrated in is truly "not merged" when absent.
		const unmerged = legacy.records
			.map((rec) => rec.taskId)
			.filter((taskId) => !tasks.has(taskId) && !priorMigrated.has(taskId));
		if (unmerged.length > 0) {
			options.onLegacyFault?.(legacyUnmergedMessage(paths, [], unmerged));
			return;
		}
	}
 // Second gate: the legacy package bytes must still be the ones seen at read time. A package appended to, replaced or emptied after the read is always kept (v2 was already written first, so this change is not lost).
	let fingerprint: string;
	try {
		const read = readRegularFileDetailedSync(paths.assignedTasks);
		if (!read.ok) return;
		fingerprint = createHash("sha256").update(read.bytes).digest("hex");
	} catch {
		return;
	}
	if (fingerprint !== legacy.fingerprint) {
		options.onLegacyFault?.(legacyChangedMessage(paths));
		return;
	}
	try {
		rmSync(paths.assignedTasks, { force: true });
	} catch {
  // A failed legacy-file cleanup does not affect the consistency of the new ledger.
	}
}

/* Builds the run snapshot written into `UnifiedTaskRecord.run`. */
export function toRunSnapshot(
	pending: PendingTask & { sender: string; generation: number; acceptedAt: number; started?: TaskStart; reworkPrompt?: string; reworkWorktree?: WorktreeRecord; priorReportKey?: string },
	sessionId?: string,
): TaskRunSnapshot {
	return {
		...(sessionId ? { sessionId } : {}),
		sender: pending.sender,
		generation: pending.generation,
		acceptedAt: pending.acceptedAt,
		...(pending.started ? { started: pending.started } : {}),
		...(pending.isolate !== undefined ? { isolate: pending.isolate } : {}),
		...(pending.worktreeId ? { worktreeId: pending.worktreeId } : {}),
		...(pending.readOnly ? { readOnly: true } : {}),
		...(pending.contextMode ? { contextMode: pending.contextMode } : {}),
		...(pending.files?.length ? { files: pending.files } : {}),
		...(pending.writeScope?.length ? { writeScope: pending.writeScope } : {}),
		...(pending.reworkPrompt ? { reworkPrompt: pending.reworkPrompt } : {}),
		...(pending.reworkWorktree ? { reworkWorktree: pending.reworkWorktree } : {}),
		...(pending.priorReportKey ? { priorReportKey: pending.priorReportKey } : {}),
	};
}

/* Why the ledger was not persisted: lock busy (retryable), read/parse corruption, or write IO failure. */
/**
 * Reasons for not persisting:
 * - `busy`: the lock stayed held by another Ordon process and the retry budget ran out (the callback never ran);
 * - `read`: the ledger cannot be read or its JSON is broken (fail-closed, the callback never ran);
 * - `write`: the callback ran but the write failed (memory does not advance, memory and disk stay consistent);
 * - `callback`: the callback itself threw (including a rejected lock acquisition inside it); no retry can save that.
 */
export type TaskLedgerUnpersistedReason = "busy" | "read" | "write" | "callback";

/**
 * Return of `mutate`: either it really persisted and gives the callback result, or it says clearly "not persisted + why".
 *
 * Callers must branch on `applied` and must never treat `{ applied: false }` as success;
 * only `closing` (the process is exiting and deliberately does not persist) returns `applied: true`.
 */
export type TaskStoreMutation<T> =
	| { applied: true; value: T }
	| { applied: false; reason: TaskLedgerUnpersistedReason };

/**
 * Unified error for a ledger that was not persisted this time.
 *
 * `strict` call sites (task creation, already-started credentials, rollback deletion, closeout deletion) must get a definite failure and must not have it masked as a success by
 * the "non-strict degradation"; `cause` keeps the original `ProjectBusyError` or the IO error,
 * so callers can tell whether a retry is worthwhile.
 */
export class TaskLedgerUnpersistedError extends Error {
	readonly reason: TaskLedgerUnpersistedReason;

	constructor(reason: TaskLedgerUnpersistedReason, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "TaskLedgerUnpersistedError";
		this.reason = reason;
	}
}

/* Retry budget for a busy lock (synchronous): 5ms interval x about 100 tries ≈ 500ms (real contention usually lasts only a few milliseconds of one write). */
export const TASK_LEDGER_RETRY_DEFAULTS = { attempts: 100, intervalMs: 5 } as const;

/* Synchronous sleep: blocks only this process for a few milliseconds, safer than putting an await inside a synchronous read-modify-write (the lock callback must be synchronous). */
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(sleepCell, 0, 0, ms);
}

/* Optional parameters of `mutate`: closing, retry budget and warning landing point are all injected here. */
export interface TaskStoreMutateOptions<T = unknown> {
 /* A failed write (including a broken read or an exhausted busy-lock retry) throws `TaskLedgerUnpersistedError` directly. */
	strict?: boolean;
 /* After closing it deliberately does not persist: the existing semantics are kept, with no retry and no warning. */
	closing?: boolean;
 /* Retry budget for a busy lock, overriding the constructor default (unit tests use it to take the fast path). */
	retry?: { attempts?: number; intervalMs?: number };
 /* Landing point for not-persisted warnings (the host wires it to `host.onWarning`). */
	onUnpersisted?: (message: string) => void;
	/**
  * Runs synchronously after `writeTaskLedger` succeeded while still holding the exclusive `state.sqlite` lock (e.g. an atomic `renameSync` report plus metric appends),
  * eliminating blind overwrites outside the lock and cross-file races; a callback exception never rolls back the persisted ledger and is collected by the caller.
	 */
	afterWrite?: (value: T) => void;
	/**
  * Runs while still holding the exclusive `state.sqlite` lock when a rollback callback or the write fails (to undo companion files the callback already landed);
  * it must never be compensated after the lock is released, or it would overwrite someone else's later write.
	 */
	onFailure?: (error: unknown) => void;
}

/* Constructor dependencies: unit tests can inject a warning callback and a shorter retry budget. */
export interface TaskStoreDeps {
	onUnpersisted?: (message: string) => void;
	/**
  * Reported once when the ledger file exists but cannot be read (corrupt / 0 bytes / missing fields).
	 *
  * Separate from `onUnpersisted`: a broken read is not "this change was not persisted" but "the data on disk cannot be trusted",
  * so the user must see it at startup rather than only when the first write happens.
	 */
	onReadFault?: (message: string) => void;
	retry?: { attempts?: number; intervalMs?: number };
}

/**
 * Unified task ledger manager:
 * - single source of truth `.pi/ordon/teams/<name>/tasks.json` (version=2)
 * - cross-foreground synchronous read-modify-write via `withStateLock`, syncing this process's in-memory Map
 *
 * The only legal write order is: **take the lock -> read disk -> run the callback once -> write disk -> sync memory only after success**.
 * So memory only ever converges to "the disk state of the last successful read/write"; no ghost "in memory but not on disk" can appear;
 * and any failing step writes nothing and touches no memory, only warning or throwing.
 */
export class TaskStore {
	readonly records = new Map<string, UnifiedTaskRecord>();
	private readonly paths: OrdonPaths;
	private readonly deps: TaskStoreDeps;
	private statKey: string | undefined;
 /* Reason for the last failed disk read; cleared after a successful read. Entry points such as `getTaskText` use it to return a visible error instead of an empty ledger. */
	private readFaultError: Error | undefined;
 /* `statKey` of the already-reported broken read: repeatedly reloading the same broken file warns once. */
	private readFaultKey: string | undefined;
 /* Dedupe for legacy package (`assigned-tasks.json`) warnings: repeatedly reading the same broken/unmerged package reports once, and again only when its content changes. */
	private legacyFaultKey: string | undefined;
 /* Dedupe for illegal-state warnings on v1 legacy snapshot records: repeatedly reading the same `tasks.json` reports once, and again only when its content changes. */
	private snapshotFaultKey: string | undefined;
 /* The same not-persisted warning is reported once per 5 seconds, so one busy lock does not flood 20+ call sites into a warning storm. */
	private lastWarning: { message: string; at: number } | undefined;

	constructor(paths: OrdonPaths, deps: TaskStoreDeps = {}) {
		this.paths = paths;
		this.deps = deps;
	}

	private currentStatKey(): string {
		return `${reportStatKey(this.paths.tasks)}|${reportStatKey(this.paths.assignedTasks)}`;
	}

	private syncMemory(next: Map<string, UnifiedTaskRecord>): void {
		this.records.clear();
		for (const [id, rec] of next) this.records.set(id, rec);
	}

	load(): void {
		this.reload(true);
	}

 /* "exists but cannot be read" state of the ledger currently on disk (`undefined` = normal, or no ledger yet). */
	get readFault(): Error | undefined {
		return this.readFaultError;
	}

 /* Whether this process ever read the ledger successfully (`statKey` only advances after a successful read). On a broken read it distinguishes "old snapshot / once read as empty" from a genuine cold start, without persisting. */
	get hasLoadedLedger(): boolean {
		return this.statKey !== undefined;
	}

	private clearReadFault(): void {
		this.readFaultError = undefined;
		this.readFaultKey = undefined;
	}

	private reportReadFault(error: Error, statKey: string): void {
		this.readFaultError = error;
  // The same broken file (unchanged statKey) is reported once; after a repair or a new break (content change) it is reported again.
		if (this.readFaultKey === statKey) return;
		this.readFaultKey = statKey;
		this.deps.onReadFault?.(
			`Task ledger is corrupt; showing the last successfully read in-memory snapshot (possibly stale); the file on disk was left untouched: ${error.message}`,
		);
	}

	/**
  * Warning for a broken/partially merged legacy package `assigned-tasks.json`: deduped only against that package's own statKey.
	 *
  * It shares the host warning channel with `onReadFault` but **does not** write `readFaultError`: the main ledger itself is still readable,
  * and treating this as "the whole ledger is unreadable" would make GET_TASK and the status block report a fault snapshot wrongly.
	 */
	private reportLegacyFault(message: string): void {
		const key = reportStatKey(this.paths.assignedTasks);
		if (this.legacyFaultKey === key) return;
		this.legacyFaultKey = key;
		this.deps.onReadFault?.(message);
	}

	/**
  * Rows skipped by migration compatibility inside the v1 legacy snapshot: deduped only against `tasks.json`'s own statKey, and they do not write `readFaultError`
  * (the other rows remain readable; treating this as "the whole ledger is unreadable" would make GET_TASK and the status block report a fault snapshot wrongly).
	 */
	private reportSnapshotFault(message: string): void {
		const key = reportStatKey(this.paths.tasks);
		if (this.snapshotFaultKey === key) return;
		this.snapshotFaultKey = key;
		this.deps.onReadFault?.(message);
	}

	reload(force = false): void {
		const nextKey = this.currentStatKey();
  // A cache hit must still re-read when the ledger is broken: the repair may be "delete the broken file / restore the old keys", so the same key does not mean recovered.
		if (!force && this.readFaultError === undefined && nextKey === this.statKey) return;
		try {
			const disk = readTaskLedger(this.paths, {
				onLegacyFault: (message) => this.reportLegacyFault(message),
				onSnapshotFault: (message) => this.reportSnapshotFault(message),
			});
			this.syncMemory(disk);
			this.statKey = nextKey;
			this.clearReadFault();
		} catch (error) {
   // On a failed disk read the in-memory state is kept (not silently cleared), but it is never treated as "no tasks":
   // the fault is recorded and reported so both the startup warning and `get_task` receipts can see it; `statKey` is not advanced either,
   // otherwise ordinary later reloads under the same file state would be skipped by the cache hit and the recovered ledger would never be read.
			this.reportReadFault(error instanceof Error ? error : new Error(String(error)), nextKey);
		}
	}

	/**
  * The callback runs inside `withStateLock`, so it must be synchronous: `T & NotPromise<T>` makes an `async`,
  * promise-returning or thenable callback a compile error (as `pnpm typecheck`), never a silent early unlock followed by
  * a read-then-write continuing outside the transaction.
  */
	mutate<T>(
		mutate: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
		options?: TaskStoreMutateOptions<T>,
	): TaskStoreMutation<T> {
		if (options?.closing) {
   // After closing, it deliberately does not persist (the process is exiting and the file on disk is re-read at the next start): no retry, no warning.
			const value = mutate(this.records, () => {});
			options.afterWrite?.(value);
			return { applied: true, value };
		}
		const attempts = Math.max(0, options?.retry?.attempts ?? this.deps.retry?.attempts ?? TASK_LEDGER_RETRY_DEFAULTS.attempts);
		const intervalMs = Math.max(0, options?.retry?.intervalMs ?? this.deps.retry?.intervalMs ?? TASK_LEDGER_RETRY_DEFAULTS.intervalMs);
		let busy: ProjectBusyError | undefined;
		for (let attempt = 0; attempt <= attempts; attempt += 1) {
			if (attempt > 0) sleepSync(intervalMs);
			try {
				return this.commitOnce(mutate, options);
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) {
					if (error instanceof TaskLedgerUnpersistedError && !options?.strict) {
      // Broken read, broken write or a throwing callback: no retry can save it, so warn and degrade directly - but the return value clearly says "not persisted",
      // so the caller never gets a fake result.
						this.warn(options, error.message);
						return { applied: false, reason: error.reason };
					}
					throw error;
				}
    // Only a busy lock is worth retrying; a broken read/write is not helped by retries and was already thrown in the branches above.
				busy = error;
			}
		}
		const message = `task ledger is busy (another Ordon process holds the lock); nothing was persisted this time, please retry later: ${busy?.message ?? ""}`;
  // Even strict mode warns: the caller receives a retryable error, while the user/foreground still needs the "this really was not persisted" hint;
  // only `closing` deliberately does not persist and never warns.
		this.warn(options, message);
		if (options?.strict) throw new TaskLedgerUnpersistedError("busy", message, busy);
  // Non-strict: the callback never ran and the in-memory ledger does not advance - consistent with disk, creating no ghost task.
		return { applied: false, reason: "busy" };
	}

 /* One complete commit after taking the lock: read disk -> callback once -> write disk -> sync memory only after the write succeeded. */
	private commitOnce<T>(
		mutate: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
		options?: TaskStoreMutateOptions<T>,
	): TaskStoreMutation<T> {
  // The callback's non-thenable constraint is checked at the `mutate` boundary above, so the in-lock result keeps its full
  // `TaskStoreMutation<T>` type instead of being narrowed to `unknown` and cast back (a cast would hide a future regression).
  // TaskStore.mutate already has its own configurable retry loop, so a single attempt passes timeoutMs: 0 explicitly to stop retries stacking onto busy_timeout.
		const committed = withStateLock(this.paths, (): TaskStoreMutation<T> => {
			let disk: Map<string, UnifiedTaskRecord>;
			let legacyRead: LegacyAssignedRead | undefined;
			let legacyMigrated: string[] | undefined;
			let legacyUnverified: string[] | undefined;
			try {
				const ledger = readTaskLedgerState(this.paths, {
					onLegacyFault: (message) => this.reportLegacyFault(message),
					onSnapshotFault: (message) => this.reportSnapshotFault(message),
					onLegacyRead: (read) => {
						legacyRead = read;
					},
				});
				disk = ledger.tasks;
				legacyMigrated = ledger.legacyMigrated;
				legacyUnverified = ledger.legacyUnverified;
    // This read succeeded: whatever broken-read warning was reported before, the ledger counts as recovered.
				this.clearReadFault();
			} catch (error) {
    // fail-closed: never overwrite the whole ledger using this process's memory as the base. That would silently erase a work order another foreground just wrote
    // (including pending_review and lastReportText) together with its rollback path.
				throw new TaskLedgerUnpersistedError(
					"read",
					`Task ledger is corrupt; nothing was persisted this time: ${(error as Error).message}`,
					error,
				);
			}
			// A callback may change records yet forget markDirty (71 call sites rely on manual discipline, and multi-row edits are where it is missed most).
			// When missed, the old implementation still did syncMemory(disk) and returned applied:true: memory stayed at the old disk value, nothing was written,
			// yet the caller carried on believing it had taken effect. The callback therefore edits a *tracked view* of the freshly parsed ledger
			// (`trackLedgerMap`): any write that can reach disk - a record field, a nested object/array, or `set`/`delete`/`clear` -
			// marks `dirty` itself, so a forgotten `markDirty` still persists, and no `JSON.stringify` snapshot is needed to find out.
			const tracker: LedgerChangeTracker = { dirty: false, proxies: new WeakMap(), targets: new WeakMap() };
			let result: T;
			try {
				result = untrackValue(
					mutate(trackLedgerMap(disk, tracker), () => {
						tracker.dirty = true;
					}),
					tracker,
				);
			} catch (error) {
    // The callback must run **exactly once**: a busy lock raised from inside the callback must never be mistaken by the outer loop for "lock not acquired"
    // and re-run the callback after a sleep (that would run it again with half a change). It is always classified as a non-retryable callback failure.
				try {
					options?.onFailure?.(error);
				} catch {
     // Compensation is best effort and preserves the original callback error.
				}
				if (error instanceof ProjectBusyError) {
					throw new TaskLedgerUnpersistedError(
						"callback",
						`task ledger callback failed to acquire the lock; nothing was persisted this time, please retry later: ${error.message}`,
						error,
					);
				}
    // A non-lock error inside the callback (e.g. `insert`'s "task X already exists" / "... still has paused tasks") is the caller's own
    // business failure and is thrown as-is in both modes - wrapping it as a persistence failure would be swallowed into silence by the degraded path.
				throw error;
			}
			if (tracker.dirty) {
				try {
					writeTaskLedger(this.paths, disk, {
						onLegacyFault: (message) => this.reportLegacyFault(message),
						...(legacyRead ? { legacyRead } : {}),
						...(legacyMigrated ? { legacyMigrated } : {}),
						...(legacyUnverified ? { legacyUnverified } : {}),
					});
				} catch (error) {
					try {
						options?.onFailure?.(error);
					} catch {
      // Compensation is best effort and preserves the original write error.
					}
					if (options?.strict) {
						throw new TaskLedgerUnpersistedError(
							"write",
							`task ledger write failed; nothing was persisted this time, please retry later: ${(error as Error).message}`,
							error,
						);
					}
     // Non-strict: not a byte of memory changes (memory and disk stay consistent) and "not applied" is returned explicitly -
     // the callback really did run once but its result was not persisted, so the caller must never treat it as success.
					this.warn(options, `task ledger write failed; nothing was persisted this time, please retry later: ${(error as Error).message}`);
					return { applied: false, reason: "write" };
				}
			}
			// Memory is synced only after a real write to disk (or when no write was needed): memory/disk consistency converges only here.
			this.syncMemory(disk);
			this.statKey = this.currentStatKey();
			return { applied: true, value: result };
		}, { timeoutMs: 0 });
		if (committed.applied && options?.afterWrite) {
			try {
				// Run companion persistence (report writes, task-history append, metrics.sqlite, member-profiles.sqlite)
				// AFTER releasing the 500ms `state.sqlite` lock so secondary SQLite locks and disk I/O never nest under it.
				// Exceptions are collected inside the caller and never forged into "ledger not persisted".
				options.afterWrite(committed.value);
			} catch {
				// Best-effort companion persistence after ledger commit.
			}
		}
		return committed;
	}

 /* One not-persisted warning: the same text is printed once per 5 seconds to avoid flooding. */
	private warn(options: Pick<TaskStoreMutateOptions, "onUnpersisted"> | undefined, message: string): void {
		const onUnpersisted = options?.onUnpersisted ?? this.deps.onUnpersisted;
		if (!onUnpersisted) return;
		const now = Date.now();
		if (this.lastWarning && this.lastWarning.message === message && now - this.lastWarning.at < 5_000) return;
		this.lastWarning = { message, at: now };
		onUnpersisted(message);
	}

	get(taskId: string): UnifiedTaskRecord | undefined {
		return this.records.get(taskId);
	}

	ofMember(name: string): UnifiedTaskRecord[] {
		this.reload();
		const out: UnifiedTaskRecord[] = [];
		for (const rec of this.records.values()) {
			if (rec.target === name) out.push(rec);
		}
		return out;
	}

	all(): UnifiedTaskRecord[] {
		this.reload();
		return [...this.records.values()];
	}
}
