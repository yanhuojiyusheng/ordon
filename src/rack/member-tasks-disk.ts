/**
 * Pure disk readers, containment guards, and incremental file caches for Rack-side `get_wf` / `get_task`.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WORKFLOW_HISTORY_REL, WORKTREE_INDEX_DIR_NAME, verificationFileRel, worktreeIndexFileRel } from "../project/state-paths.ts";
import { memberDirName, memberPathInside } from "../project/paths.ts";
import { loadRosterForRead } from "../team/team.ts";
import { actingVacantDeptsOfActor } from "../team/dept-tree.ts";
import { normalizeTaskTitle, type TaskContract } from "../workflow/brief.ts";
import {
	computeWorkflowContentDigest,
	sanitizeStoredWorkflow,
	workflowHasMutableContent,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../workflow/graph-model.ts";
import { readRegularFileDetailedSync, readRegularFileSync, redactCommandSecrets, type RegularFileReadResult } from "../workflow/report.ts";
import type { TaskDependency, TaskDependencyBlock } from "../workflow/task-deps.ts";
import { normalizeVerificationLedgerLenient } from "../workflow/verification.ts";
import { collectWorkflowVerificationIds } from "../workflow/settlement-summary.ts";
import type { GetWfJsonVerificationRun } from "../workflow/wf-snapshot.ts";
import { computeActorReadScope, managerOwnsDelegatedTask } from "../workflow/wf-read-model.ts";
import { computeWorktreeContentDigest } from "../workflow/worktree-fingerprint.ts";
import { projectRootFromOrdonRoot } from "./member-cwd.ts";

export interface DiskTaskRecord {
	taskId?: string;
	target?: string;
	assigner?: string;
	assignerLabel?: string;
	assignerDepartment?: string;
	assignerGeneration?: number;
	state?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	/** Originating workflow id when this row is a workflow step task. */
	workflowId?: string;
	/** Originating workflow node id when this row is a workflow step task. */
	workflowNodeId?: string;
	/** Originating pool name when dispatched to a `MemberPool`. */
	pool?: string;
	/** `true` while sitting in a pool's shared waiting queue awaiting an idle member. */
	waitingPool?: boolean;
	reviewOf?: string;
	reviewOfVersion?: number;
	followUpOf?: string;
	findingRef?: string;
	dependsOn?: TaskDependency[];
	waitingDependency?: boolean;
	dependencyBlock?: TaskDependencyBlock;
	reviewVerdict?: {
		status?: string;
		reviewer?: string;
		reviewerLabel?: string;
		reviewTaskId?: string;
		forVersion?: number;
		summary?: string;
		reportPath?: string;
		at?: number;
	};
	text?: string;
	goal?: string;
	contract?: TaskContract;
	brief?: { goal?: string };
	lastReworkText?: string;
	lastReportText?: string;
	notes?: unknown;
	taskFile?: string;
	worktreeBranch?: string;
	worktreeId?: string;
	reportPath?: string;
	readOnly?: boolean;
	independent?: boolean;
	reportedDone?: boolean;
	requireVerdict?: boolean;
	reworkCount?: number;
	deliverableVersion?: number;
	deliverablePath?: string;
	deliverableDiffStat?: { files?: number; added?: number; deleted?: number; binary?: number };
	deliverableVerifySummary?: string;
	lastBlockerText?: string;
	lastBlockerAt?: number;
	metricStatus?: string;
	createdAt?: number;
	startedAt?: number;
	roundStartedAt?: number;
	lastProgressAt?: number;
	deliveredAt?: number;
	reviewStartedAt?: number;
	reviewFinishedAt?: number;
	/** Generation that owned this row (absent on legacy rows): a rehired name must not see its predecessor's rows. */
	generation?: number;
	/** Legacy v1 snapshot run snapshot lifted by `liftLegacySnapshotRecord` (parity with Host `liftLegacyJournal`). */
	run?: unknown;
	plan?: unknown;
}

interface DiskHistoryParent {
	taskId: string;
	target?: string;
	assigner?: string;
	assignerLabel?: string;
	assignerDepartment?: string;
	workflowId?: string;
	parentTaskId?: string;
	title?: string;
	text?: string;
	outcome?: string;
	summary?: string;
}

/**
 * Legal ledger states: the same set as `TASK_LEDGER_STATES` in `src/workflow/task-store.ts`.
 *
 * The rack subprocess runs under `--experimental-strip-types` and can only value-import modules with a `.ts` suffix, while `task-store.ts` value-imports
 * all carry `.js` suffixes and cannot be imported; so a literal copy lives here. `test/workflow/task-store-state-set-drift.test.ts` (F10) statically imports both
 * constants and pins "both sides judge the same ledger identically" in both directions, and `DISK_LEDGER_STATES` is exported only so that guard can see it —
 * this module must never import `task-store.ts`, not even type-only.
 */
export const DISK_LEDGER_STATES = ["active", "queued", "pending_review"] as const;

/** String-form check over the literal tuple, with no import added (the rack module must keep its strip-types one-way boundary). */
const isDiskLedgerState = (state: unknown): state is (typeof DISK_LEDGER_STATES)[number] =>
	typeof state === "string" && DISK_LEDGER_STATES.some((valid) => valid === state);

/**
 * Safe-name/target rules mirrored from the foreground `src/project/paths.ts` (`NAME_RE` / `assertSafeName`) and
 * `src/workflow/task-store.ts` (`isValidLedgerTarget`). The rack module runs in the strip-types direct-run closure and
 * cannot value-import those `.js`-suffixed modules, so the rules live here and are pinned to the host by drift tests.
 */
const DISK_SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DISK_POOL_TARGET_PREFIX_RE = /^pool:/i;

function isSafeDiskName(name: string): boolean {
	return DISK_SAFE_NAME_RE.test(name);
}

function isValidDiskTarget(target: string): boolean {
	if (target === "boss") return true;
	const pool = DISK_POOL_TARGET_PREFIX_RE.test(target) ? target.replace(DISK_POOL_TARGET_PREFIX_RE, "") : undefined;
	return isSafeDiskName(pool !== undefined ? pool : target);
}

/**
 * Failure detail for a non-blocking state read (`readRegularFileDetailedSync`): a FIFO/special placeholder and an I/O error
 * both degrade to a controlled reason instead of hanging the rack subprocess.
 */
function describeReadFailure(result: RegularFileReadResult): string {
	if (result.ok) return "";
	if (result.reason === "missing") return "file does not exist (ENOENT)";
	if (result.reason === "fifo") return "not a regular file (FIFO)";
	if (result.reason === "not-regular") return `not a regular file (${result.detail})`;
	return (result.error as Error).message;
}

/** Drop malformed optional fields at the rack read boundary, mirroring the host v2 sanitizer. */
function sanitizeDiskOptionalFields(record: DiskTaskRecord): DiskTaskRecord {
	const out = { ...record };
	for (const key of [
		"reportPath",
		"lastReportText",
		"taskFile",
		"worktreeBranch",
		"assignerLabel",
		"assigner",
		"assignerDepartment",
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
		if (Object.hasOwn(out, key) && typeof out[key] !== "string") delete out[key];
	}
	// Trim/normalize the optional strings whose host v2 reader trims and drops blank values.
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
		const value = out[key];
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (trimmed) out[key] = trimmed;
		else delete out[key];
	}
	const normalizedTitle = normalizeTaskTitle(out.title);
	if (normalizedTitle) out.title = normalizedTitle;
	else delete out.title;
	if (typeof out.reviewOf === "string") out.reviewOf = out.reviewOf.trim();
	if (typeof out.assigner === "string") out.assigner = out.assigner.trim();
	if (typeof out.assignerDepartment === "string") out.assignerDepartment = out.assignerDepartment.trim();
	for (const key of ["reworkCount", "deliverableVersion"] as const) {
		const value = out[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 1) out[key] = Math.floor(value);
		else delete out[key];
	}
	if (typeof out.reviewOfVersion === "number" && Number.isFinite(out.reviewOfVersion) && out.reviewOfVersion >= 0) {
		out.reviewOfVersion = Math.floor(out.reviewOfVersion);
	} else {
		delete out.reviewOfVersion;
	}
	if (typeof out.lastBlockerAt === "number" && Number.isFinite(out.lastBlockerAt) && out.lastBlockerAt > 0) {
		out.lastBlockerAt = Math.floor(out.lastBlockerAt);
	} else {
		delete out.lastBlockerAt;
	}
	const cleanVerdict = sanitizeDiskReviewVerdict(out.reviewVerdict);
	if (cleanVerdict) out.reviewVerdict = cleanVerdict;
	else delete out.reviewVerdict;
	if (out.notes !== undefined && !Array.isArray(out.notes)) delete out.notes;
	return out;
}

/** Mirror Host `sanitizeReviewVerdict`: a malformed verdict (missing identity/time or invalid status) is dropped, never rendered. */
function sanitizeDiskReviewVerdict(raw: unknown): DiskTaskRecord["reviewVerdict"] | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const status = rec.status;
	if (status !== "accepted" && status !== "changes_required" && status !== "gaps_found" && status !== "reviewed") {
		return undefined;
	}
	if (typeof rec.reviewer !== "string" || !rec.reviewer.trim()) return undefined;
	if (typeof rec.reviewTaskId !== "string" || !rec.reviewTaskId.trim()) return undefined;
	if (typeof rec.at !== "number" || !Number.isFinite(rec.at) || rec.at <= 0) return undefined;
	const reviewer = rec.reviewer.trim();
	return {
		status,
		reviewer,
		reviewerLabel:
			typeof rec.reviewerLabel === "string" && rec.reviewerLabel.trim() ? rec.reviewerLabel.trim() : reviewer,
		reviewTaskId: rec.reviewTaskId.trim(),
		...(typeof rec.forVersion === "number" && Number.isFinite(rec.forVersion) && rec.forVersion >= 1
			? { forVersion: Math.floor(rec.forVersion) }
			: {}),
		...(typeof rec.summary === "string" && rec.summary.trim() ? { summary: rec.summary.trim() } : {}),
		...(typeof rec.reportPath === "string" && rec.reportPath.trim() ? { reportPath: rec.reportPath.trim() } : {}),
		at: Math.floor(rec.at),
	};
}

/**
 * Mirror Host `liftLegacyJournal` for a v1 `tasks.json` snapshot row: old runtime rows carry `sender`/`acceptedAt`
 * instead of `assignerLabel`/`createdAt` and keep `run` fields nested; Rack must present the same canonical view
 * (and keep `readOnly` visible to the Rack execution guard).
 */
function liftLegacySnapshotRecord(rec: DiskTaskRecord, taskId: string, target: string, state: string): DiskTaskRecord {
	const raw = rec as DiskTaskRecord & {
		sender?: unknown;
		acceptedAt?: unknown;
		sessionId?: unknown;
		started?: unknown;
		isolate?: unknown;
		contextMode?: unknown;
		files?: unknown;
		writeScope?: unknown;
		reworkPrompt?: unknown;
		reworkWorktree?: unknown;
		priorReportKey?: unknown;
	};
	const malformedAssigner = raw.assigner !== undefined && typeof raw.assigner !== "string";
	const assigner = typeof raw.assigner === "string" ? raw.assigner.trim() : malformedAssigner ? undefined : "boss";
	const malformedAssignerLabel = raw.assignerLabel !== undefined && typeof raw.assignerLabel !== "string";
	const sender = typeof raw.sender === "string" ? raw.sender : undefined;
	const acceptedAt = typeof raw.acceptedAt === "number" && Number.isFinite(raw.acceptedAt) ? raw.acceptedAt : undefined;
	const legacyReadOnly = Boolean(raw.readOnly);
	const run = {
		...(typeof raw.sessionId === "string" && raw.sessionId ? { sessionId: raw.sessionId } : {}),
		...(sender !== undefined ? { sender } : {}),
		...(typeof raw.generation === "number" ? { generation: raw.generation } : {}),
		...(acceptedAt !== undefined ? { acceptedAt } : {}),
		...(raw.started !== undefined ? { started: raw.started } : {}),
		...(raw.isolate !== undefined ? { isolate: raw.isolate } : {}),
		...(legacyReadOnly ? { readOnly: true } : {}),
		...(raw.contextMode !== undefined ? { contextMode: raw.contextMode } : {}),
		...(Array.isArray(raw.files) && raw.files.length > 0 ? { files: raw.files } : {}),
		...(Array.isArray(raw.writeScope) && raw.writeScope.length > 0 ? { writeScope: raw.writeScope } : {}),
		...(typeof raw.reworkPrompt === "string" ? { reworkPrompt: raw.reworkPrompt } : {}),
		...(raw.reworkWorktree !== undefined ? { reworkWorktree: raw.reworkWorktree } : {}),
		...(typeof raw.priorReportKey === "string" ? { priorReportKey: raw.priorReportKey } : {}),
	};
	return {
		taskId,
		target,
		...(assigner !== undefined ? { assigner } : {}),
		...(malformedAssignerLabel ? {} : { assignerLabel: sender || assigner || "boss" }),
		...(typeof raw.assignerDepartment === "string" ? { assignerDepartment: raw.assignerDepartment.trim() } : {}),
		...(typeof raw.assignerGeneration === "number" ? { assignerGeneration: raw.assignerGeneration } : {}),
		...(raw.text !== undefined ? { text: typeof raw.text === "string" ? raw.text : String(raw.text) } : {}),
		state,
		...(acceptedAt !== undefined ? { createdAt: acceptedAt } : {}),
		...(typeof raw.generation === "number" ? { generation: raw.generation } : {}),
		...(legacyReadOnly ? { readOnly: true } : {}),
		run,
	};
}

/**
 * Ledger read result. Judging is by **file role**, never by version branch:
 *
 * - main ledger `tasks.json` is strict: bad JSON / unknown version / non-array `tasks` / a record missing `taskId`·`target` / an illegal `state` value
 *   → `ok:false` (report the whole file as broken; the caller must surface it explicitly and never treat it as an empty table — dropping one record lets the next write erase it forever).
 * - legacy package `assigned-tasks.json` is lenient (same policy as the foreground `readLegacyAssigned`): an unparseable structure yields a single
 *   "unreadable" diagnostic, an illegal record yields a single "merged incompletely" diagnostic, **valid rows are merged as usual**, and diagnostics never hide valid tasks;
 *   merging is still bounded by the v2 header's `legacyMigrated` authority — rows already migrated and later removed from the main table by settlement/stop
 *   must not resurrect even if the legacy package still holds them (same `migrated` filter as the foreground `readTaskLedgerState`); the legacy package only backfills rows that were never migrated.
 *
 * When `diagnostics` is non-empty it must be presented together with the receipt (the foreground warns via `onLegacyFault`, the rack side appends it to the `get_task` receipt).
 */
export type DiskLedgerRead =
	| { ok: true; tasks: DiskTaskRecord[]; diagnostics: string[] }
	| { ok: false; reason: string; path: string };

type LegacyDiskRead =
	| { status: "absent" }
	| { status: "parsed"; records: DiskTaskRecord[]; invalid: string[] }
	| { status: "broken"; reason: string };

/** Main ledger read. With `version: 1`, a record-level invalid state in an old runtime snapshot goes into `diagnostics`; with `version: 2`, one invalid record marks the whole file bad. */
function readStrictTaskLedger(path: string):
	| { ok: true; version: 1 | 2; tasks: DiskTaskRecord[]; migrated: string[]; diagnostics: string[] }
	| { ok: false; reason: string; path: string } {
	let rawText: string;
	const read = readRegularFileDetailedSync(path);
	if (!read.ok) {
		// A FIFO/special placeholder (or IO error) is reported as an unreadable ledger, never hung on.
		return { ok: false, path, reason: `File read failed: ${describeReadFailure(read)}` };
	}
	rawText = read.text;
	if (rawText.trim().length === 0) return { ok: false, path, reason: "File exists but is 0 bytes, leaving nothing to parse" };
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch (error) {
		return { ok: false, path, reason: `JSON parse failed: ${(error as Error).message}` };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, path, reason: "Invalid top-level structure (version must be 1/2 and tasks must be an array)" };
	}
	const envelope = raw as { version?: unknown; tasks?: unknown };
	if ((envelope.version !== 1 && envelope.version !== 2) || !Array.isArray(envelope.tasks)) {
		return { ok: false, path, reason: "Invalid top-level structure (version must be 1/2 and tasks must be an array)" };
	}
	const version = envelope.version as 1 | 2;
	// v2 header `legacyMigrated` is persistent proof of "these legacy ids were migrated": they can only be missing from the main table because settlement/stop removed them,
	// so the legacy package must not backfill them again (otherwise a task finished in the foreground would come back to life on the rack side). Garbage in the header is ignored, not reported as a broken main ledger.
	const migrated: string[] = [];
	const rawMigrated = (envelope as { legacyMigrated?: unknown }).legacyMigrated;
	if (version === 2 && Array.isArray(rawMigrated)) {
		for (const taskId of rawMigrated) {
			if (typeof taskId === "string" && taskId.trim()) migrated.push(taskId.trim());
		}
	}
	const tasks: DiskTaskRecord[] = [];
	const snapshotInvalid: string[] = [];
	const seenTaskIds = new Set<string>();
	for (const [index, entry] of (envelope.tasks as unknown[]).entries()) {
		const where = `Record ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			return { ok: false, path, reason: `${where} is not an object` };
		}
		const rec = entry as DiskTaskRecord;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) return { ok: false, path, reason: `${where} is missing taskId` };
		if (!isSafeDiskName(taskId)) {
			const detail = `${where} (taskId=${JSON.stringify(taskId)}) has invalid taskId: invalid task id: ${JSON.stringify(taskId)} (allowed: A-Z a-z 0-9 . _ -)`;
			if (version === 2) return { ok: false, path, reason: detail };
			snapshotInvalid.push(detail);
			continue;
		}
		if (typeof rec.target !== "string" || !rec.target.trim()) {
			return { ok: false, path, reason: `${where} (taskId=${taskId}) is missing target` };
		}
		const target = rec.target.trim();
		if (!isValidDiskTarget(target)) {
			const detail = `${where} (taskId=${taskId}) has invalid target ${JSON.stringify(target)}: expected "boss", a safe member name, or "pool:<safe name>"`;
			if (version === 2) return { ok: false, path, reason: detail };
			snapshotInvalid.push(detail);
			continue;
		}
		// Legacy snapshots and leftover migrated rows naturally have no state: normalize to `active`, or the status block and lists would hide the whole record.
		// An illegal value written by v1 is a manual edit or migration leftover: migration compatibility skips only that row plus one diagnostic (same policy as the foreground v1 branch);
		// v2 is the single source of truth, so one illegal row breaks the whole file — dropping a row lets the next write erase it forever.
		const state = rec.state === undefined ? "active" : rec.state;
		if (typeof state !== "string" || !state.trim() || !isDiskLedgerState(state)) {
			const detail = `${where} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`;
			if (version === 2) return { ok: false, path, reason: `${detail} (valid values: ${DISK_LEDGER_STATES.join("/")})` };
			snapshotInvalid.push(detail);
			continue;
		}
		// One taskId is one work order, keyed on the trimmed id: `" t1 "` and `"t1"` collide. Both v2 and legacy v1 snapshots fail the whole read,
		// exactly like the foreground `task-store.ts` (the v1 snapshot branch throws on duplicate ids too).
		if (seenTaskIds.has(taskId)) {
			return {
				ok: false,
				path,
				reason: `${where} (taskId=${taskId}) duplicates the taskId of an earlier record; loading both is impossible and one row would be silently dropped on the next write`,
			};
		}
		seenTaskIds.add(taskId);
		const source = version === 1 ? liftLegacySnapshotRecord(rec, taskId, target, state) : { ...rec, taskId, target, state };
		const normalized: DiskTaskRecord = sanitizeDiskOptionalFields(source);
		if (typeof source.assigner === "string") normalized.assigner = source.assigner.trim();
		tasks.push(normalized);
	}
	const diagnostics = snapshotInvalid.length > 0 ? [snapshotUnmergedMessage(path, snapshotInvalid)] : [];
	return { ok: true, version, tasks, migrated, diagnostics };
}

/** Tolerant read of the old format: structural damage (0 bytes / bad JSON / wrong top level / version not 1 / tasks not an array) is reported separately from record-level invalidity. */
function readLegacyTaskLedger(path: string): LegacyDiskRead {
	// Non-blocking read: a missing file is "absent"; a FIFO/special placeholder or IO error is "broken" (diagnostic only).
	const read = readRegularFileDetailedSync(path);
	if (!read.ok) {
		if (read.reason === "missing") return { status: "absent" };
		return { status: "broken", reason: `File read failed: ${describeReadFailure(read)}` };
	}
	const rawText = read.text;
	if (rawText.trim().length === 0) return { status: "broken", reason: "File exists but is 0 bytes, leaving nothing to parse" };
	let raw: unknown;
	try {
		raw = JSON.parse(rawText);
	} catch (error) {
		return { status: "broken", reason: `JSON parse failed: ${(error as Error).message}` };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { status: "broken", reason: "Top level is not an object" };
	const envelope = raw as { version?: unknown; tasks?: unknown };
	if (envelope.version !== 1) return { status: "broken", reason: `version is not 1 (read ${String(envelope.version)})` };
	if (!Array.isArray(envelope.tasks)) return { status: "broken", reason: "tasks is not an array" };
	const records: DiskTaskRecord[] = [];
	const invalid: string[] = [];
	const seenTaskIds = new Set<string>();
	for (const [index, entry] of (envelope.tasks as unknown[]).entries()) {
		const where = `Record ${index + 1}`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			invalid.push(`${where} is not an object`);
			continue;
		}
		const rec = entry as DiskTaskRecord;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!taskId) {
			invalid.push(`${where} is missing taskId`);
			continue;
		}
		if (!isSafeDiskName(taskId)) {
			invalid.push(`${where} (taskId=${JSON.stringify(taskId)}) has invalid taskId: invalid task id: ${JSON.stringify(taskId)} (allowed: A-Z a-z 0-9 . _ -)`);
			continue;
		}
		if (typeof rec.target !== "string" || !rec.target.trim()) {
			invalid.push(`${where} (taskId=${taskId}) is missing target`);
			continue;
		}
		const target = rec.target.trim();
		if (!isValidDiskTarget(target)) {
			invalid.push(
				`${where} (taskId=${taskId}) has invalid target ${JSON.stringify(target)}: expected "boss", a safe member name, or "pool:<safe name>"`,
			);
			continue;
		}
		// Legacy package rows naturally have no state: normalize to active; an explicitly broken value invalidates only that row, not the whole package.
		const state = rec.state === undefined ? "active" : rec.state;
		if (typeof state !== "string" || !state.trim() || !isDiskLedgerState(state)) {
			invalid.push(`${where} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`);
			continue;
		}
		// Keep the first copy and name the collision in diagnostics, same policy as the foreground legacy package reader.
		if (seenTaskIds.has(taskId)) {
			invalid.push(`${where} (taskId=${taskId}) duplicates the taskId of an earlier record`);
			continue;
		}
		seenTaskIds.add(taskId);
		const normalized: DiskTaskRecord = sanitizeDiskOptionalFields({ ...rec, taskId, target, state });
		if (typeof rec.assigner === "string") normalized.assigner = rec.assigner.trim();
		records.push(normalized);
	}
	return { status: "parsed", records, invalid };
}

interface CachedDiskTaskHistory {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	committedOffset: number;
	byId: Map<string, DiskHistoryParent>;
	settledIds: Set<string>;
}

const DISK_TASK_HISTORY_CACHE_MAX = 16;
const EMPTY_DISK_TASK_HISTORY: CachedDiskTaskHistory = {
	ino: -1,
	size: 0,
	mtimeMs: 0,
	ctimeMs: 0,
	committedOffset: 0,
	byId: new Map(),
	settledIds: new Set(),
};
const diskTaskHistoryCache = new Map<string, CachedDiskTaskHistory>();

function parseDiskTaskHistoryLinesInto(
	text: string,
	byId: Map<string, DiskHistoryParent>,
	settledIds: Set<string>,
): void {
	if (!text) return;
	for (const line of text.split(/\r?\n/)) {
		const cleaned = (line.charCodeAt(0) === 0xfeff ? line.slice(1) : line).trim();
		if (!cleaned) continue;
		const parsed = parseHistoryLine(cleaned);
		const parsedId = typeof parsed?.taskId === "string" ? parsed.taskId.trim() : "";
		if (!parsed || !parsedId) continue;
		byId.set(parsedId, {
			taskId: parsedId,
			target: typeof parsed.target === "string" ? parsed.target : undefined,
			assigner: typeof parsed.assigner === "string" ? parsed.assigner : undefined,
			assignerLabel: typeof parsed.assignerLabel === "string" ? parsed.assignerLabel : undefined,
			assignerDepartment: typeof parsed.assignerDepartment === "string" ? parsed.assignerDepartment : undefined,
			workflowId: typeof parsed.workflowId === "string" ? parsed.workflowId : undefined,
			parentTaskId: typeof parsed.parentTaskId === "string" ? parsed.parentTaskId : undefined,
			title: typeof parsed.title === "string" ? parsed.title : undefined,
			text: typeof parsed.text === "string" ? parsed.text : undefined,
			outcome: typeof parsed.outcome === "string" ? parsed.outcome : undefined,
			summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
		});
		if (parsed.outcome === "done" || parsed.outcome === "cancelled" || parsed.outcome === "stopped") {
			settledIds.add(parsedId);
		}
	}
}

function loadDiskTaskHistoryFile(filePath: string): CachedDiskTaskHistory {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath);
	} catch {
		diskTaskHistoryCache.delete(filePath);
		return EMPTY_DISK_TASK_HISTORY;
	}
	if (!st.isFile()) {
		diskTaskHistoryCache.delete(filePath);
		return EMPTY_DISK_TASK_HISTORY;
	}
	const cached = diskTaskHistoryCache.get(filePath);
	if (
		cached &&
		cached.ino === st.ino &&
		cached.size === st.size &&
		cached.mtimeMs === st.mtimeMs &&
		cached.ctimeMs === st.ctimeMs
	) {
		return cached;
	}
	// Monotonic append fast path on same inode: read only newly appended bytes from `committedOffset`.
	if (cached && cached.ino === st.ino && cached.committedOffset >= 0 && st.size > cached.size && st.size >= cached.committedOffset) {
		let fd: number | undefined;
		try {
			fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			const fdSt = fstatSync(fd);
			if (fdSt.isFile() && fdSt.ino === cached.ino && fdSt.size >= cached.committedOffset && fdSt.size > cached.size) {
				const len = fdSt.size - cached.committedOffset;
				const buf = Buffer.allocUnsafe(len);
				let totalRead = 0;
				while (totalRead < len) {
					const n = readSync(fd, buf, totalRead, len - totalRead, cached.committedOffset + totalRead);
					if (n <= 0) break;
					totalRead += n;
				}
				if (totalRead === len) {
					const lastNl = buf.lastIndexOf(0x0a);
					const committedLen = lastNl >= 0 ? lastNl + 1 : 0;
					const trailingText = committedLen < buf.length ? buf.subarray(committedLen).toString("utf8") : "";
					if (trailingText.trim().length === 0) {
						const committedText = committedLen > 0 ? buf.subarray(0, committedLen).toString("utf8") : "";
						const nextById = committedLen > 0 ? new Map(cached.byId) : cached.byId;
						const nextSettled = committedLen > 0 ? new Set(cached.settledIds) : cached.settledIds;
						if (committedText) parseDiskTaskHistoryLinesInto(committedText, nextById, nextSettled);
						const next: CachedDiskTaskHistory = {
							ino: fdSt.ino,
							size: fdSt.size,
							mtimeMs: fdSt.mtimeMs,
							ctimeMs: fdSt.ctimeMs,
							committedOffset: cached.committedOffset + committedLen,
							byId: nextById,
							settledIds: nextSettled,
						};
						diskTaskHistoryCache.set(filePath, next);
						return next;
					}
				}
			}
		} catch {
			// Fall through to full read below.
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

	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) {
		diskTaskHistoryCache.delete(filePath);
		return EMPTY_DISK_TASK_HISTORY;
	}
	const byId = new Map<string, DiskHistoryParent>();
	const settledIds = new Set<string>();
	parseDiskTaskHistoryLinesInto(read.text, byId, settledIds);
	const lastNl = read.bytes.lastIndexOf(0x0a);
	const committedOffset = read.bytes.length === 0 || lastNl === read.bytes.length - 1 ? read.bytes.length : -1;
	let cacheable = false;
	try {
		const fresh = statSync(filePath);
		cacheable =
			fresh.isFile() &&
			fresh.ino === st.ino &&
			fresh.size === read.bytes.length &&
			fresh.mtimeMs === st.mtimeMs &&
			fresh.ctimeMs === st.ctimeMs;
	} catch {
		cacheable = false;
	}
	const entry: CachedDiskTaskHistory = {
		ino: st.ino,
		size: read.bytes.length,
		mtimeMs: st.mtimeMs,
		ctimeMs: st.ctimeMs,
		committedOffset,
		byId,
		settledIds,
	};
	if (cacheable) {
		if (diskTaskHistoryCache.size >= DISK_TASK_HISTORY_CACHE_MAX && !diskTaskHistoryCache.has(filePath)) {
			const oldest = diskTaskHistoryCache.keys().next().value;
			if (oldest !== undefined) diskTaskHistoryCache.delete(oldest);
		}
		diskTaskHistoryCache.set(filePath, entry);
	} else {
		diskTaskHistoryCache.delete(filePath);
	}
	return entry;
}

/**
 * The taskId set from settled/stopped task history (`task-history.jsonl`, plus the legacy location).
 *
 * Mirror of the foreground `settledTaskIds()` (`src/workflow/task-store.ts`): the rack subprocess runs strip-types and cannot value-import heavy logic,
 * so it parses on its own, with both sides locked together by assertions in `test/workflow/task-store-v1-snapshot-settle.test.ts`. Evidence boundaries: only **terminal states** are honored
 * (`done`/`cancelled`/`stopped`); normal/non-terminal history rows must not hide valid legacy tasks; a missing or unreadable history is no evidence
 * and backfills as "never migrated" as usual. taskIds are globally unique and never recycled, and role/target play no part in the judgment.
 */
function settledHistoryTaskIds(ordonRoot: string): ReadonlySet<string> {
	const legacy = loadDiskTaskHistoryFile(join(ordonRoot, "task-history.jsonl"));
	const current = loadDiskTaskHistoryFile(join(ordonRoot, "logs", "task-history.jsonl"));
	if (legacy.settledIds.size === 0) return current.settledIds;
	if (current.settledIds.size === 0) return legacy.settledIds;
	const ids = new Set<string>(legacy.settledIds);
	for (const id of current.settledIds) ids.add(id);
	return ids;
}

function legacyBrokenMessage(path: string, reason: string): string {
	return `The legacy task ledger assigned-tasks.json cannot be read (${reason}); the original file is kept and excluded from merging, while valid tasks are still listed from the main ledger: ${path}`;
}

function legacyUnmergedMessage(path: string, invalid: readonly string[]): string {
	return `The legacy task ledger assigned-tasks.json could not be fully merged (${invalid.length} invalid record(s): ${invalid.join("; ")}; valid records were merged into the main ledger); the original file is kept for manual review: ${path}`;
}

/** Rows skipped by the v1 snapshot migration for compatibility (the same sentence as `snapshotUnmergedMessage` in the foreground `task-store.ts`). */
function snapshotUnmergedMessage(path: string, invalid: readonly string[]): string {
	return `legacy snapshot tasks.json (v1) has ${invalid.length} record(s) with an unusable legacy entry (${invalid.join("; ")}); migration compatibility skips those rows and loads the rest, and they will no longer be included when written as v2: ${path}`;
}

/**
 * Legacy runtimes and manual edits can leave surrounding whitespace in task and review identity fields
 * (`taskId`/`target`/`assigner`/`assignerDepartment`/`reviewOf`/`reviewVerdict` identity fields). Trim them at
 * the parse boundary while preserving absent (undefined) and explicit empty-string semantics, so rack
 * get_task/wait checks match the canonical keys.
 */
function normalizeDiskTaskRecord(record: DiskTaskRecord): DiskTaskRecord {
	let normalized = record;
	for (const field of ["taskId", "target", "assigner", "reviewOf"] as const) {
		const value = normalized[field];
		if (typeof value === "string" && value.trim() !== value) {
			normalized = { ...normalized, [field]: value.trim() };
		}
	}
	if (typeof normalized.assignerDepartment === "string") {
		const trimmed = normalized.assignerDepartment.trim();
		if (trimmed !== normalized.assignerDepartment) normalized = { ...normalized, assignerDepartment: trimmed };
	} else if (Object.hasOwn(normalized, "assignerDepartment")) {
		const cleaned = { ...normalized };
		delete cleaned.assignerDepartment;
		normalized = cleaned;
	}
	if (
		normalized.reviewVerdict &&
		typeof normalized.reviewVerdict === "object" &&
		!Array.isArray(normalized.reviewVerdict)
	) {
		let verdict = normalized.reviewVerdict;
		let changed = false;
		for (const field of ["reviewer", "reviewerLabel", "reviewTaskId", "summary", "reportPath"] as const) {
			const value = verdict[field];
			if (typeof value === "string" && value.trim() !== value) {
				if (!changed) {
					verdict = { ...verdict };
					changed = true;
				}
				verdict[field] = value.trim();
			}
		}
		if (changed) normalized = { ...normalized, reviewVerdict: verdict };
	}
	return normalized;
}

const DISK_TASK_LEDGER_CACHE_LIMIT = 32;
const diskTaskLedgerCache = new Map<
	string,
	{ stamp: string; tasks: readonly DiskTaskRecord[]; diagnostics: readonly string[] }
>();

/** Clear the process-local stat-validated `readDiskTaskLedger` cache (primarily for tests). */
export function clearDiskTaskLedgerCache(): void {
	diskTaskLedgerCache.clear();
}

function ledgerFileStamp(path: string): string | undefined {
	try {
		const st = statSync(path, { bigint: true });
		return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
		return undefined;
	}
}

export function readDiskTaskLedger(ordonRoot: string): DiskLedgerRead {
	const primaryPath = join(ordonRoot, "tasks.json");
	const legacyPath = join(ordonRoot, "assigned-tasks.json");
	const primaryStamp = ledgerFileStamp(primaryPath);
	const legacyStamp = ledgerFileStamp(legacyPath);
	// Cache v2 primary-only reads keyed by exact `(dev, ino, mtimeNs, size)` — atomic renames always change
	// inode/mtimeNs/size so cached entries are never stale, while broken/legacy reads stay uncached.
	const cacheableStamp =
		primaryStamp !== undefined && legacyStamp === "missing" ? `${primaryStamp}|${legacyStamp}` : undefined;
	if (cacheableStamp !== undefined) {
		const hit = diskTaskLedgerCache.get(ordonRoot);
		if (hit && hit.stamp === cacheableStamp) {
			return {
				ok: true,
				tasks: structuredClone(hit.tasks) as DiskTaskRecord[],
				diagnostics: [...hit.diagnostics],
			};
		}
	}
	let tasks: DiskTaskRecord[] = [];
	let version: 0 | 1 | 2 = 0;
	const migrated = new Set<string>();
	const primaryDiagnostics: string[] = [];
	if (existsSync(primaryPath)) {
		const primary = readStrictTaskLedger(primaryPath);
		if (!primary.ok) {
			diskTaskLedgerCache.delete(ordonRoot);
			return { ok: false, path: primary.path, reason: primary.reason };
		}
		tasks = primary.tasks;
		version = primary.version;
		for (const taskId of primary.migrated) migrated.add(taskId);
		primaryDiagnostics.push(...primary.diagnostics);
	}
	const diagnostics: string[] = [...primaryDiagnostics];
	const legacy = readLegacyTaskLedger(legacyPath);
	if (legacy.status === "broken") {
		// Legacy package structure broken: diagnostic only, never report the ledger as broken — valid main-ledger tasks must stay visible (same path as the foreground `legacyBrokenMessage`).
		diagnostics.push(legacyBrokenMessage(legacyPath, legacy.reason));
	} else if (legacy.status === "parsed") {
		const merged = new Map(tasks.map((rec) => [rec.taskId as string, rec]));
		// First read after upgrade (a v2 header written by an older version has no `legacyMigrated`): rows already settled/stopped and dropped from v2
		// are identified as "migrated and terminal" via settlement history, same policy as the foreground `readTaskLedgerState`; history is read only when orphan rows exist.
		const orphans = legacy.records.filter((rec) => !merged.has(rec.taskId as string) && !migrated.has(rec.taskId as string));
		if (orphans.length > 0) {
			const settled = settledHistoryTaskIds(ordonRoot);
			for (const rec of orphans) {
				if (settled.has(rec.taskId as string)) migrated.add(rec.taskId as string);
			}
		}
		for (const rec of legacy.records) {
			const existing = merged.get(rec.taskId as string);
			if (!existing) {
				// Authority boundary: absent from the main table but recorded as "migrated" in the v2 header → it was deliberately deleted after settlement/stop, so the legacy package must not resurrect it.
				if (migrated.has(rec.taskId as string)) continue;
				merged.set(rec.taskId as string, rec);
				continue;
			}
			// Main ledger v2 is the unified source of truth and is never overwritten by the legacy package; the legacy package backfills only when the main ledger is missing or a legacy snapshot (keeping generation/run).
			if (version === 2) continue;
			merged.set(rec.taskId as string, {
				...rec,
				...(existing.generation !== undefined ? { generation: existing.generation } : {}),
				...(existing.run !== undefined ? { run: existing.run } : {}),
			});
		}
		tasks = [...merged.values()];
		if (legacy.invalid.length > 0) diagnostics.push(legacyUnmergedMessage(legacyPath, legacy.invalid));
	}
	const normalized = tasks.map(normalizeDiskTaskRecord);
	if (cacheableStamp !== undefined) {
		// Re-stat after reading to avoid caching content against a stale pre-write stamp on concurrent atomic replace.
		const afterPrimaryStamp = ledgerFileStamp(primaryPath);
		const afterLegacyStamp = ledgerFileStamp(legacyPath);
		if (afterPrimaryStamp === primaryStamp && afterLegacyStamp === legacyStamp) {
			diskTaskLedgerCache.delete(ordonRoot);
			diskTaskLedgerCache.set(ordonRoot, {
				stamp: cacheableStamp,
				tasks: structuredClone(normalized),
				diagnostics: [...diagnostics],
			});
			while (diskTaskLedgerCache.size > DISK_TASK_LEDGER_CACHE_LIMIT) {
				const oldest = diskTaskLedgerCache.keys().next().value;
				if (oldest === undefined) break;
				diskTaskLedgerCache.delete(oldest);
			}
		} else {
			diskTaskLedgerCache.delete(ordonRoot);
		}
	} else {
		diskTaskLedgerCache.delete(ordonRoot);
	}
	return { ok: true, tasks: normalized, diagnostics };
}

/**
 * Thin wrapper kept for older callers: `undefined` means `tasks.json` exists but cannot be read (truly corrupt).
 *
 * New code should use [`readDiskTaskLedger`] directly: this wrapper loses both "what broke" and the legacy diagnostics.
 */
export function loadDiskTaskRecords(ordonRoot: string): DiskTaskRecord[] | undefined {
	const read = readDiskTaskLedger(ordonRoot);
	return read.ok ? read.tasks : undefined;
}

/**
 * Parse JSONL line by line: a truncated/half-written line is simply "no evidence on this line" and must never abort the whole history scan;
 * crash scenes (process killed, disk full) most often leave a half line, and one bad line must not bury earlier valid parent-task records.
 */
function parseHistoryLine(raw: string): Partial<DiskHistoryParent> | undefined {
	try {
		const parsed = JSON.parse(raw) as Partial<DiskHistoryParent> | null;
		return parsed && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export function findParentInHistory(ordonRoot: string, parentId: string): DiskHistoryParent | undefined {
	const wantedId = parentId.trim();
	if (!wantedId) return undefined;
	const current = loadDiskTaskHistoryFile(join(ordonRoot, "logs", "task-history.jsonl")).byId.get(wantedId);
	if (current) return current;
	return loadDiskTaskHistoryFile(join(ordonRoot, "task-history.jsonl")).byId.get(wantedId);
}

/**
 * Compute every vacant child department currently backstopped by an in-post manager (multi-level chains included).
 * Reused by the subprocess-side `get_task` and `wait({ tasks })` checks so an acting superior is not rejected by a local wait after receiving a taskId.
 */
export function actingVacantDeptsOf(ordonRoot: string, memberName: string, role: string): Set<string> {
	if (role !== "manager") return new Set<string>();
	try {
		// Normalized roster view (`readDiskTeamJson`) so legacy department aliases / roles match `loadTeam`.
		return actingVacantDeptsOfActor(readDiskTeamJson(ordonRoot), memberName, role);
	} catch {
		// A failed team.json read does not block basic get_task / wait.
		return new Set<string>();
	}
}

/**
 * Whether `record` counts as a task delegated by `memberName`: assigned directly, or a legacy row whose
 * `assignerDepartment` belongs to a vacant department `memberName` backstops. Shared by the get_task receipt and
 * the rack wait validation so both match the canonical (trimmed) department key.
 */
export function isDelegatedDiskTask(
	record: DiskTaskRecord,
	memberName: string,
	actingVacantDepts: ReadonlySet<string>,
): boolean {
	return managerOwnsDelegatedTask(record, memberName, actingVacantDepts);
}

/**
 * Manager wait ownership read from disk for the rack: the same `canOwnWorkflow` scope the host uses
 * (direct owner, same-department inheritance after a manager replacement, and the acting-vacant backstop),
 * plus delegated tasks matched through the canonical department key.
 */
export function readDiskManagerWaitOwnership(
	ordonRoot: string,
	memberName: string,
	role: string,
	diskTasks: readonly DiskTaskRecord[],
): {
	actingVacantDepts: Set<string>;
	delegatedTasks: DiskTaskRecord[];
	ownedWorkflows: GraphWorkflowRecord[];
} {
	if (role !== "manager") {
		return { actingVacantDepts: new Set(), delegatedTasks: [], ownedWorkflows: [] };
	}
	const actorScope = computeActorReadScope(readDiskTeamJson(ordonRoot), memberName, role);
	const actingVacantDepts = actorScope.actingVacantDepts;
	return {
		actingVacantDepts,
		delegatedTasks: diskTasks.filter((record) => isDelegatedDiskTask(record, memberName, actingVacantDepts)),
		ownedWorkflows: Object.values(readDiskWorkflows(ordonRoot)).filter((wf) => actorScope.canOwnWorkflow(wf)),
	};
}

/** Read running `bg_task` IDs owned by `ownerName` directly from `<ordonRoot>/bg-tasks.json` (strip-types safe, non-blocking). */
export function readDiskRunningBgTaskIds(
	ordonRoot: string,
	ownerName: string,
	generation?: number,
): Set<string> {
	const out = new Set<string>();
	const text = readRegularFileSync(join(ordonRoot, "bg-tasks.json"));
	if (text === undefined) return out;
	try {
		const raw = JSON.parse(text) as { tasks?: unknown };
		if (!Array.isArray(raw?.tasks)) return out;
		for (const item of raw.tasks) {
			if (!item || typeof item !== "object") continue;
			const rec = item as { id?: unknown; status?: unknown; owner?: unknown; ownerGeneration?: unknown };
			if (rec.status !== "running" && rec.status !== "queued") continue;
			if (typeof rec.id !== "string" || !rec.id.trim()) continue;
			if (rec.owner !== ownerName) continue;
			if (
				generation !== undefined &&
				typeof rec.ownerGeneration === "number" &&
				rec.ownerGeneration !== generation
			) {
				continue;
			}
			out.add(rec.id.trim());
		}
	} catch {
		// Unreadable or partially written bg-tasks.json degrades cleanly to empty set.
	}
	return out;
}

/**
 * Read running and recent completed `bg_task` verification runs owned by `ownerName` from `<ordonRoot>/bg-tasks.json`
 * (strip-types safe, non-blocking, M13-redacted).
 */
export function readDiskRecentBgTasks(
	ordonRoot: string,
	ownerName: string,
	generation?: number,
	maxCompleted = 5,
	now = Date.now(),
): GetWfJsonVerificationRun[] {
	const text = readRegularFileSync(join(ordonRoot, "bg-tasks.json"));
	if (text === undefined) return [];
	try {
		const raw = JSON.parse(text) as { tasks?: unknown };
		if (!Array.isArray(raw?.tasks)) return [];
		const validStatuses = new Set(["queued", "running", "passed", "failed", "cancelled", "timed_out"]);
		interface ParsedBg {
			id: string;
			status: GetWfJsonVerificationRun["status"];
			label?: string;
			command?: string;
			target: string;
			taskId?: string;
			startedAt: number;
			finishedAt?: number;
			commit?: string;
			tainted?: boolean;
		}
		const mine: ParsedBg[] = [];
		for (const item of raw.tasks) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			if (rec.owner !== ownerName) continue;
			if (
				generation !== undefined &&
				typeof rec.ownerGeneration === "number" &&
				rec.ownerGeneration !== generation
			) {
				continue;
			}
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			const status = typeof rec.status === "string" && validStatuses.has(rec.status)
				? (rec.status as GetWfJsonVerificationRun["status"])
				: undefined;
			if (!id || !status) continue;
			const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) ? rec.startedAt : now;
			const finishedAt = typeof rec.finishedAt === "number" && Number.isFinite(rec.finishedAt) ? rec.finishedAt : undefined;
			const taskId = typeof rec.taskId === "string" && rec.taskId.trim() ? rec.taskId.trim() : undefined;
			const dirLabel = typeof rec.dirLabel === "string" && rec.dirLabel.trim() ? rec.dirLabel.trim() : "workspace";
			const label = typeof rec.label === "string" && rec.label.trim() ? redactCommandSecrets(rec.label.trim()) : undefined;
			const command = typeof rec.command === "string" && rec.command.trim() ? redactCommandSecrets(rec.command.trim()) : undefined;
			const commit =
				typeof rec.endCommit === "string" && rec.endCommit.trim()
					? rec.endCommit.trim()
					: typeof rec.startCommit === "string" && rec.startCommit.trim()
						? rec.startCommit.trim()
						: undefined;
			mine.push({
				id,
				status,
				...(label ? { label } : {}),
				...(command ? { command } : {}),
				target: taskId ?? dirLabel,
				...(taskId ? { taskId } : {}),
				startedAt,
				...(finishedAt !== undefined ? { finishedAt } : {}),
				...(commit ? { commit } : {}),
				...(rec.taintedByMerge === true ? { tainted: true } : {}),
			});
		}
		const isActive = (s: GetWfJsonVerificationRun["status"]): boolean => s === "running" || s === "queued";
		const running = mine.filter((t) => isActive(t.status)).sort((a, b) => a.startedAt - b.startedAt);
		const finished = mine
			.filter((t) => !isActive(t.status))
			.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
			.slice(0, Math.max(0, maxCompleted));
		return [...running, ...finished].map((t) => {
			let tree: string | undefined;
			if (t.taskId?.startsWith("snap-")) {
				const wtEntry = readDiskWorktreeIndexEntry(ordonRoot, t.taskId);
				if (wtEntry?.snapshotTreeSha) tree = wtEntry.snapshotTreeSha;
			}
			const elapsedMs = Math.max(0, (isActive(t.status) ? now : (t.finishedAt ?? now)) - t.startedAt);
			return {
				id: t.id,
				status: t.status,
				...(t.label ? { label: t.label } : {}),
				...(t.command ? { command: t.command } : {}),
				target: t.target,
				elapsedMs,
				...(tree ? { tree } : {}),
				...(t.commit ? { commit: t.commit } : {}),
				...(t.tainted ? { tainted: true } : {}),
			};
		});
	} catch {
		return [];
	}
}

/** Count currently running `bg_task` records from `<ordonRoot>/bg-tasks.json` (optionally filtered to `visibleOwners`). */
export function countDiskRunningBgTasks(
	ordonRoot: string,
	visibleOwners?: ReadonlySet<string>,
): number {
	const text = readRegularFileSync(join(ordonRoot, "bg-tasks.json"));
	if (text === undefined) return 0;
	try {
		const raw = JSON.parse(text) as { tasks?: unknown };
		if (!Array.isArray(raw?.tasks)) return 0;
		let count = 0;
		for (const item of raw.tasks) {
			if (!item || typeof item !== "object") continue;
			const rec = item as { status?: unknown; owner?: unknown };
			if (rec.status !== "running" && rec.status !== "queued") continue;
			if (visibleOwners && (typeof rec.owner !== "string" || !visibleOwners.has(rec.owner))) continue;
			count += 1;
		}
		return count;
	} catch {
		return 0;
	}
}

export type DiskWorkflowLedgerReadResult =
	| { ok: true; workflows: Record<string, GraphWorkflowRecord> }
	| { ok: false; path: string; reason: string };

const DISK_WORKFLOWS_CACHE_LIMIT = 16;
const diskWorkflowsCache = new Map<string, { stamp: string; workflows: Record<string, GraphWorkflowRecord> }>();

function cloneNullProtoWorkflows<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => cloneNullProtoWorkflows(item)) as unknown as T;
	const proto = Object.getPrototypeOf(value);
	const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		out[k] = cloneNullProtoWorkflows(v);
	}
	return out as T;
}

function regularWorkflowFileStamp(file: string): string | "missing" | undefined {
	try {
		const st = lstatSync(file, { bigint: true });
		if (!st.isFile() || st.size <= 0n) return undefined;
		return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
		return undefined;
	}
}

/** Read v3 `workflows.json` directly from disk with stat-validated caching and explicit corruption reporting for member-side `get_wf`. */
export function readDiskWorkflowsDetailed(ordonRoot: string): DiskWorkflowLedgerReadResult {
	const file = join(ordonRoot, "workflows.json");
	const beforeStamp = regularWorkflowFileStamp(file);
	if (beforeStamp === "missing") {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: true, workflows: Object.create(null) as Record<string, GraphWorkflowRecord> };
	}
	if (beforeStamp !== undefined) {
		const hit = diskWorkflowsCache.get(ordonRoot);
		if (hit && hit.stamp === beforeStamp) {
			return { ok: true, workflows: cloneNullProtoWorkflows(hit.workflows) };
		}
	}
	const read = readRegularFileDetailedSync(file);
	if (!read.ok) {
		diskWorkflowsCache.delete(ordonRoot);
		if (read.reason === "missing") {
			return { ok: true, workflows: Object.create(null) as Record<string, GraphWorkflowRecord> };
		}
		return { ok: false, path: file, reason: `File read failed: ${describeReadFailure(read)}` };
	}
	if (read.text.trim().length === 0) {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: false, path: file, reason: "File exists but is 0 bytes, leaving nothing to parse" };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(read.text) as unknown;
	} catch (error) {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: false, path: file, reason: `invalid JSON (${(error as Error).message})` };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: false, path: file, reason: "root value is not an object" };
	}
	const obj = raw as { version?: unknown; workflows?: unknown };
	if (obj.version !== 3) {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: false, path: file, reason: `unsupported version (${String(obj.version)})` };
	}
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) {
		diskWorkflowsCache.delete(ordonRoot);
		return { ok: false, path: file, reason: "workflows field is not an object" };
	}
	const workflows = obj.workflows as Record<string, unknown>;
	const out = Object.create(null) as Record<string, GraphWorkflowRecord>;
	for (const [id, item] of Object.entries(workflows)) {
		if (!Object.hasOwn(workflows, id) || id === "__proto__" || id === "constructor" || id === "prototype") continue;
		const sanitized = sanitizeStoredWorkflow(item, id);
		if (sanitized.ok) out[id] = sanitized.workflow;
	}
	if (beforeStamp !== undefined) {
		const afterStamp = regularWorkflowFileStamp(file);
		if (afterStamp === beforeStamp) {
			diskWorkflowsCache.delete(ordonRoot);
			diskWorkflowsCache.set(ordonRoot, { stamp: beforeStamp, workflows: cloneNullProtoWorkflows(out) });
			while (diskWorkflowsCache.size > DISK_WORKFLOWS_CACHE_LIMIT) {
				const oldest = diskWorkflowsCache.keys().next().value;
				if (oldest === undefined) break;
				diskWorkflowsCache.delete(oldest);
			}
		} else {
			diskWorkflowsCache.delete(ordonRoot);
		}
	} else {
		diskWorkflowsCache.delete(ordonRoot);
	}
	return { ok: true, workflows: out };
}

/** Read v3 `workflows.json` directly from disk for member-side `get_wf` and `checkMemberWait` (best-effort, fail-safe). */
export function readDiskWorkflows(ordonRoot: string): Record<string, GraphWorkflowRecord> {
	const res = readDiskWorkflowsDetailed(ordonRoot);
	return res.ok ? res.workflows : {};
}

export function resolveDiskWorktreePath(ordonRoot: string, wtId: string | undefined): string | undefined {
	if (!wtId) return undefined;
	const safeSlug = wtId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	const indexFile = safeSlug ? join(ordonRoot, "worktree-index", `${safeSlug}.json`) : "";
	// Non-blocking read: a FIFO/special placeholder at the index entry counts as missing.
	const indexText = indexFile ? readRegularFileSync(indexFile) : undefined;
	if (indexText !== undefined) {
		try {
			const rec = JSON.parse(indexText) as { path?: unknown };
			if (typeof rec.path === "string" && rec.path.trim()) {
				const candidate = diskStatePathInside(ordonRoot, rec.path.trim());
				if (candidate && existsSync(candidate)) return candidate;
			}
		} catch {
			// Fall back to canonical team worktree directory below.
		}
	}
	const fallback = diskStatePathInside(ordonRoot, join(ordonRoot, "worktrees", wtId));
	return fallback && existsSync(fallback) ? fallback : undefined;
}

export function readDiskWorkflowVerifications(
	ordonRoot: string,
	wf: GraphWorkflowRecord,
): Array<NonNullable<ReturnType<typeof normalizeVerificationLedgerLenient>>["entries"][number]> {
	const verEntries: Array<
		NonNullable<ReturnType<typeof normalizeVerificationLedgerLenient>>["entries"][number]
	> = [];
	for (const vid of collectWorkflowVerificationIds(wf)) {
		const vRel = verificationFileRel(vid);
		const vFile = vRel ? join(ordonRoot, vRel) : "";
		// Non-blocking read: a FIFO/special placeholder at the verification file counts as absent.
		const vText = vFile ? readRegularFileSync(vFile) : undefined;
		if (vText === undefined) continue;
		try {
			const parsed = normalizeVerificationLedgerLenient(JSON.parse(vText) as unknown, vid);
			if (parsed?.entries.length) verEntries.push(...parsed.entries);
		} catch {
			// Best-effort read.
		}
	}
	return verEntries;
}

export function sampleDiskLiveDigest(
	ordonRoot: string,
	wf: GraphWorkflowRecord,
): string | null | undefined {
	if (!wf.worktreeId && !wf.contentRevisions?.length) return undefined;
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const membersRoot = join(ordonRoot, "members");
	const wtPath = wf.worktreeId ? resolveDiskWorktreePath(ordonRoot, wf.worktreeId) : undefined;
	const sampled = wf.worktreeId
		? wtPath
			? computeWorktreeContentDigest(wtPath)
			: undefined
		: workflowHasMutableContent(wf)
			? computeWorkflowContentDigest(wf, {
					...(projectRoot ? { projectRoot } : {}),
					membersRoot,
				})
			: undefined;
	return sampled ?? (wf.worktreeId ? null : undefined);
}


export function readDiskWorktreeIndexEntry(
	ordonRoot: string,
	wtId: string,
): { taskId?: string; kind?: string; department?: string; root?: string; path?: string; branch?: string; base?: string; baseCommit?: string; parentPath?: string; snapshotTreeSha?: string } | undefined {
	const rel = worktreeIndexFileRel(wtId);
	if (!rel) return undefined;
	const text = readRegularFileSync(join(ordonRoot, rel));
	if (text === undefined) return undefined;
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		// Worktree/department `path` and `parentPath` must resolve via real path inside the team state root (Host
		// `loadWorktreesDetailed` drops escaping member worktrees), so settlement diff/fingerprint probes and integration
		// previews never read or run git against an outside repository. `root` is different: a real record stores the
		// project repository root, which legitimately lives outside the team state, so it is validated against the
		// trusted project root derived from the ordon-root context instead.
		const containedPath = (value: unknown): string | undefined =>
			typeof value === "string" && value.trim() ? diskStatePathInside(ordonRoot, value.trim()) : undefined;
		const path = containedPath(parsed.path);
		const parentPath = containedPath(parsed.parentPath);
		const root = resolveDiskIndexProjectRoot(ordonRoot, parsed.root);
		const snapshotMeta = parsed.snapshotMeta && typeof parsed.snapshotMeta === "object" ? (parsed.snapshotMeta as { treeSha?: unknown }) : undefined;
		const snapshotTreeSha = typeof snapshotMeta?.treeSha === "string" && snapshotMeta.treeSha.trim() ? snapshotMeta.treeSha.trim() : undefined;
		return {
			...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
			...(typeof parsed.kind === "string" ? { kind: parsed.kind } : {}),
			...(typeof parsed.department === "string" ? { department: parsed.department } : {}),
			...(root ? { root } : {}),
			...(path ? { path } : {}),
			...(typeof parsed.branch === "string" ? { branch: parsed.branch } : {}),
			...(typeof parsed.base === "string" ? { base: parsed.base } : {}),
			...(typeof parsed.baseCommit === "string" && parsed.baseCommit.trim() ? { baseCommit: parsed.baseCommit.trim() } : {}),
			...(parentPath ? { parentPath } : {}),
			...(snapshotTreeSha ? { snapshotTreeSha } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Resolve a worktree-index `root` against the trusted project root taken from the ordon-root context
 * (`projectRootFromOrdonRoot`): a recorded root is kept only when it is that project root or a real repository root
 * containing it (`worktree.ts` records `repoRoot(anchor)`); a missing/escaping/arbitrary path falls back to the trusted
 * project root. This keeps the default-team / boss-direct workflow settlement drift working (its `driftTargetDir`
 * falls back to `root`) without trusting index data for the repository location.
 */
function resolveDiskIndexProjectRoot(ordonRoot: string, rawRoot: unknown): string | undefined {
	const trusted = projectRootFromOrdonRoot(ordonRoot);
	const candidate = typeof rawRoot === "string" && rawRoot.trim() ? resolve(ordonRoot, rawRoot.trim()) : undefined;
	if (candidate) {
		try {
			const candidateReal = realpathSync.native(candidate);
			if (!trusted) return candidate;
			const trustedReal = realpathSync.native(trusted);
			if (candidateReal === trustedReal) return candidate;
			const rel = relative(candidateReal, trustedReal);
			const containsProject = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
			if (containsProject && existsSync(join(candidateReal, ".git"))) return candidate;
		} catch {
			// Non-existent or unreadable recorded root: fall back to the trusted project root.
		}
	}
	return trusted;
}

export function canonicalDiskPath(dir: string): string {
	try {
		return realpathSync.native(dir);
	} catch {
		return resolve(dir);
	}
}

export function findDiskDeptWorktreeInfo(
	ordonRoot: string,
	deptName: string,
): { taskId?: string; path: string; branch?: string } | undefined {
	const clean = deptName.trim();
	if (!clean) return undefined;
	const indexDir = join(ordonRoot, WORKTREE_INDEX_DIR_NAME);
	let entries: string[];
	try {
		entries = readdirSync(indexDir);
	} catch {
		return undefined;
	}
	for (const file of entries) {
		if (!file.endsWith(".json")) continue;
		const text = readRegularFileSync(join(indexDir, file));
		if (text === undefined) continue;
		try {
			const parsed = JSON.parse(text) as Record<string, unknown>;
			if (parsed.kind !== "department") continue;
			const dept = typeof parsed.department === "string" ? parsed.department.trim() : "";
			const taskId = typeof parsed.taskId === "string" ? parsed.taskId.trim() : "";
			const wtPath = typeof parsed.path === "string" ? parsed.path.trim() : "";
			const branch = typeof parsed.branch === "string" ? parsed.branch.trim() : "";
			const contained = wtPath ? diskStatePathInside(ordonRoot, wtPath) : undefined;
			if (dept === clean && contained && existsSync(contained)) {
				return { ...(taskId ? { taskId } : {}), path: contained, ...(branch ? { branch } : {}) };
			}
		} catch {
			// Skip unreadable entries.
		}
	}
	return undefined;
}

export function resolveDiskDepartmentWorktreeIdForWorkflow(
	ordonRoot: string,
	diskTeam: DiskTeamJson,
	wf: GraphWorkflowRecord,
): string | undefined {
	if (wf.worktreeId) return undefined;
	if (wf.workspace?.kind === "department" && wf.workspace.worktreeId?.trim()) {
		return wf.workspace.worktreeId.trim();
	}
	const rawMembers = diskTeam.members ?? {};
	for (const id of wf.nodeOrder) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n || n.kind !== "agent" || n.readOnly) continue;
		// Mirror `nodeUsesPipelineWorktree`: composite pipelines (`nodeOrder > 1`) and inherited parent
		// worktrees run their managers inside `wt/<wfId>`, never the standing `dept-*` branch.
		if (n.isolate !== false && (wf.parentWorktreeId || wf.nodeOrder.length > 1)) continue;
		const who = n.assignedMember ?? n.target;
		const meta = who ? rawMembers[who] : undefined;
		if (meta?.role === "manager" && meta.department?.trim()) {
			const info = findDiskDeptWorktreeInfo(ordonRoot, meta.department.trim());
			if (info?.taskId) return info.taskId;
		}
	}
	return undefined;
}

export function findDiskDeptWorktreePath(ordonRoot: string, deptName: string): string | undefined {
	return findDiskDeptWorktreeInfo(ordonRoot, deptName)?.path;
}

export function readDiskWorkflowHistoryMap(ordonRoot: string): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	return loadDiskWorkflowHistoryMap(ordonRoot);
}


export function diskMemberPathInside(ordonRoot: string, candidate: string): string | undefined {
	return memberPathInside({ root: ordonRoot, members: join(ordonRoot, "members") }, candidate) ? candidate : undefined;
}

/**
 * A worktree-index path that must stay real-path inside the team state root (mirrors Host `loadWorktreesDetailed`'s
 * `pathWithinState` + member containment): an entry whose directory is a symlink pointing outside the team state is
 * dropped, so a disk-side conflict/fingerprint probe never reads `.git`/`MERGE_HEAD` from outside the team state.
 */
export function diskStatePathInside(ordonRoot: string, candidate: string): string | undefined {
	try {
		const stateReal = realpathSync.native(ordonRoot);
		const resolved = resolve(ordonRoot, candidate);
		const candidateReal = realpathSync.native(resolved);
		const rel = relative(stateReal, candidateReal);
		if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
		return resolved;
	} catch {
		return undefined;
	}
}

/**
 * Single-read normalized roster view for disk-side readers: runs Host `loadTeam` once per read (the same
 * `parseTeam` + `migrateDirect` + `alignDepartments` + `alignPools` + `normalizeSessionFiles` pipeline the host runs,
 * with legacy session-file adoption skipped so a read stays side-effect free), so Rack sees exactly the roster Host
 * loads — valid members only, roles/departments/session paths normalized, department seats and parents aligned — instead
 * of duplicating that normalization or re-reading the file per member.
 */
export function readDiskTeamJson(ordonRoot: string): DiskTeamJson {
	const paths = {
		root: ordonRoot,
		team: join(ordonRoot, "team.json"),
		members: join(ordonRoot, "members"),
		projectRoot: projectRootFromOrdonRoot(ordonRoot) ?? ordonRoot,
		teamName: basename(ordonRoot),
	};
	try {
		const team = loadRosterForRead(paths);
		return { members: team.members, departments: team.departments, pools: team.pools };
	} catch {
		// Missing/corrupt roster: keep the disk-side readers' empty-roster tolerance.
		return {};
	}
}

/**
 * Resolve a member's canonical `members/<dir>` directory from the normalized roster (`readDiskTeamJson`): `loadRosterForRead`
 * already normalized the recorded session path (honoring a recorded in-`members/` file such as `members/<dir>/alt.jsonl`
 * while legacy flat/contested/retired recordings resolve to canonical `members/<dir>/session.jsonl`), so the session
 * file's directory is the canonical member directory. Only an unavailable session path falls back to the pure
 * metadata naming (`memberDirName`), with no extra roster read. Every candidate directory must pass Host
 * `memberPathInside` (real-path containment under `members/`), mirroring `memberDir`'s `MemberPathEscapeError` guard:
 * a `members/<dir>` or `members/` symlink pointing outside the team state makes the directory unavailable instead of
 * letting a disk-side read follow it.
 */
export function createDiskMemberDirResolver(ordonRoot: string, diskTeam: DiskTeamJson): (name: string) => string | undefined {
	const membersRoot = join(ordonRoot, "members");
	const rosterPaths = { root: ordonRoot, members: membersRoot };
	const cache = new Map<string, string | undefined>();
	return (name: string): string | undefined => {
		if (cache.has(name)) return cache.get(name);
		const record = diskTeam.members?.[name];
		let dir: string | undefined;
		if (record) {
			const sessionFile = typeof record.sessionFile === "string" && record.sessionFile.trim() ? record.sessionFile.trim() : "";
			if (sessionFile) {
				const candidate = dirname(resolve(ordonRoot, sessionFile));
				dir = memberPathInside(rosterPaths, candidate) ? candidate : undefined;
			} else {
				try {
					const candidate = join(
						membersRoot,
						memberDirName(name, record.generation ?? 1, record.codename, { department: record.department, role: record.role }),
					);
					dir = memberPathInside(rosterPaths, candidate) ? candidate : undefined;
				} catch {
					dir = undefined;
				}
			}
		}
		cache.set(name, dir);
		return dir;
	};
}


export function readDiskTeamMemberMeta(ordonRoot: string): {
	members: Record<string, { role?: string; sessionFile?: string; generation?: number }>;
	memberDirOf: (name: string) => string | undefined;
} {
	const diskTeam = readDiskTeamJson(ordonRoot);
	return { members: diskTeam.members ?? {}, memberDirOf: createDiskMemberDirResolver(ordonRoot, diskTeam) };
}


export interface DiskTeamJson {
	members?: Record<
		string,
		{
			name?: string;
			codename?: string;
			role?: string;
			department?: string;
			generation?: number;
			pool?: string;
			temporary?: boolean;
			sessionFile?: string;
		}
	>;
	departments?: Array<{ name?: string; parent?: string; manager?: string; temporary?: boolean }>;
	pools?: Array<{
		name?: string;
		role?: "worker" | "reviewer" | "explorer";
		department?: string;
		temporary?: boolean;
		autoReleasePending?: boolean;
		members?: string[];
	}>;
}

/** Non-blocking disk scan of `<ordonRoot>/worktree-index/*.json` counting non-scratch/snapshot/department worktrees owned by `memberSet`. */
export function countDiskBlockingPoolWorktrees(ordonRoot: string, memberSet: ReadonlySet<string>): number {
	if (memberSet.size === 0) return 0;
	const dir = join(ordonRoot, WORKTREE_INDEX_DIR_NAME);
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return 0;
	}
	let count = 0;
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		const text = readRegularFileSync(join(dir, file));
		if (text === undefined) continue;
		try {
			const rec = JSON.parse(text) as { owner?: unknown; kind?: unknown; taskId?: unknown };
			if (typeof rec.owner !== "string" || !memberSet.has(rec.owner)) continue;
			if (rec.kind === "scratch" || rec.kind === "snapshot" || rec.kind === "department") continue;
			if (typeof rec.taskId === "string" && (rec.taskId.startsWith("scratch-") || rec.taskId.startsWith("snap-") || rec.taskId.startsWith("dept-"))) {
				continue;
			}
			count += 1;
		} catch {
			// Skip unreadable/corrupt worktree-index entry.
		}
	}
	return count;
}

export function readDiskMemberLiveStatus(
	ordonRoot: string,
	memberDir: string | undefined,
): { state?: string; taskId?: string; lastEventAt?: number; activityPhase?: string } | undefined {
	if (!memberDir) return undefined;
	const file = diskMemberPathInside(ordonRoot, join(memberDir, "status.json"));
	if (!file) return undefined;
	const statusText = readRegularFileSync(file);
	if (!statusText) return undefined;
	try {
		const parsed = JSON.parse(statusText) as {
			state?: unknown;
			taskId?: unknown;
			lastEventAt?: unknown;
			activityPhase?: unknown;
		};
		return {
			...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
			...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
			...(typeof parsed.lastEventAt === "number" && Number.isFinite(parsed.lastEventAt) ? { lastEventAt: parsed.lastEventAt } : {}),
			...(typeof parsed.activityPhase === "string" ? { activityPhase: parsed.activityPhase } : {}),
		};
	} catch {
		return undefined;
	}
}


interface CachedDiskWorkflowHistory {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	committedOffset: number;
	byId: Map<string, GraphWorkflowHistoryRecord>;
}

const DISK_WF_HISTORY_CACHE_MAX = 16;
const EMPTY_DISK_WF_HISTORY_MAP: ReadonlyMap<string, GraphWorkflowHistoryRecord> = new Map();
const diskWfHistoryCache = new Map<string, CachedDiskWorkflowHistory>();

function parseDiskWorkflowHistoryInto(text: string, target: Map<string, GraphWorkflowHistoryRecord>): number {
	let added = 0;
	if (!text) return added;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as GraphWorkflowHistoryRecord;
			if (parsed && typeof parsed.id === "string" && parsed.id) {
				target.set(parsed.id, parsed);
				added += 1;
			}
		} catch {
			// Skip malformed lines.
		}
	}
	return added;
}

function loadDiskWorkflowHistoryMap(ordonRoot: string): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	const filePath = join(ordonRoot, WORKFLOW_HISTORY_REL);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath);
	} catch {
		diskWfHistoryCache.delete(filePath);
		return EMPTY_DISK_WF_HISTORY_MAP;
	}
	if (!st.isFile()) {
		diskWfHistoryCache.delete(filePath);
		return EMPTY_DISK_WF_HISTORY_MAP;
	}
	const cached = diskWfHistoryCache.get(filePath);
	if (
		cached &&
		cached.ino === st.ino &&
		cached.size === st.size &&
		cached.mtimeMs === st.mtimeMs &&
		cached.ctimeMs === st.ctimeMs
	) {
		return cached.byId;
	}
	// Monotonic append fast path on same inode: read only newly appended bytes from `committedOffset`.
	if (cached && cached.ino === st.ino && cached.committedOffset >= 0 && st.size > cached.size && st.size >= cached.committedOffset) {
		let fd: number | undefined;
		try {
			fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
			const fdSt = fstatSync(fd);
			if (fdSt.isFile() && fdSt.ino === cached.ino && fdSt.size >= cached.committedOffset && fdSt.size > cached.size) {
				const len = fdSt.size - cached.committedOffset;
				const buf = Buffer.allocUnsafe(len);
				let totalRead = 0;
				while (totalRead < len) {
					const n = readSync(fd, buf, totalRead, len - totalRead, cached.committedOffset + totalRead);
					if (n <= 0) break;
					totalRead += n;
				}
				if (totalRead === len) {
					const lastNl = buf.lastIndexOf(0x0a);
					const committedLen = lastNl >= 0 ? lastNl + 1 : 0;
					const trailingText = committedLen < buf.length ? buf.subarray(committedLen).toString("utf8") : "";
					// Fall back to full read if the file ends with an unterminated non-empty JSON record.
					if (trailingText.trim().length === 0) {
						const committedText = committedLen > 0 ? buf.subarray(0, committedLen).toString("utf8") : "";
						const nextById = committedLen > 0 ? new Map(cached.byId) : cached.byId;
						if (committedText) parseDiskWorkflowHistoryInto(committedText, nextById);
						const next: CachedDiskWorkflowHistory = {
							ino: fdSt.ino,
							size: fdSt.size,
							mtimeMs: fdSt.mtimeMs,
							ctimeMs: fdSt.ctimeMs,
							committedOffset: cached.committedOffset + committedLen,
							byId: nextById,
						};
						diskWfHistoryCache.set(filePath, next);
						return next.byId;
					}
				}
			}
		} catch {
			// Fall through to full read below.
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

	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) {
		diskWfHistoryCache.delete(filePath);
		return EMPTY_DISK_WF_HISTORY_MAP;
	}
	const byId = new Map<string, GraphWorkflowHistoryRecord>();
	parseDiskWorkflowHistoryInto(read.text, byId);
	const lastNl = read.bytes.lastIndexOf(0x0a);
	const committedOffset = read.bytes.length === 0 || lastNl === read.bytes.length - 1 ? read.bytes.length : -1;
	let cacheable = false;
	try {
		const fresh = statSync(filePath);
		cacheable =
			fresh.isFile() &&
			fresh.ino === st.ino &&
			fresh.size === read.bytes.length &&
			fresh.mtimeMs === st.mtimeMs &&
			fresh.ctimeMs === st.ctimeMs;
	} catch {
		cacheable = false;
	}
	const entry: CachedDiskWorkflowHistory = {
		ino: st.ino,
		size: read.bytes.length,
		mtimeMs: st.mtimeMs,
		ctimeMs: st.ctimeMs,
		committedOffset,
		byId,
	};
	if (cacheable) {
		if (diskWfHistoryCache.size >= DISK_WF_HISTORY_CACHE_MAX && !diskWfHistoryCache.has(filePath)) {
			const oldest = diskWfHistoryCache.keys().next().value;
			if (oldest !== undefined) diskWfHistoryCache.delete(oldest);
		}
		diskWfHistoryCache.set(filePath, entry);
	} else {
		diskWfHistoryCache.delete(filePath);
	}
	return entry.byId;
}

export function buildDiskArchivedLookup(
	ordonRoot: string,
): (wfId: string) => GraphWorkflowHistoryRecord | undefined {
	let byId: ReadonlyMap<string, GraphWorkflowHistoryRecord> | undefined;
	return (wfId: string) => {
		if (!byId) byId = loadDiskWorkflowHistoryMap(ordonRoot);
		return byId.get(wfId);
	};
}

export function readDiskArchivedWorkflow(ordonRoot: string, wfId: string): GraphWorkflowHistoryRecord | undefined {
	return buildDiskArchivedLookup(ordonRoot)(wfId);
}


export function buildDiskArchivedWorkflowStatusMap(
	ordonRoot: string,
	removedIds: readonly string[],
): Map<string, "completed" | "cancelled"> | undefined {
	if (removedIds.length === 0) return undefined;
	const wanted = new Set(removedIds);
	const out = new Map<string, "completed" | "cancelled">();
	const hist = readDiskWorkflowHistoryMap(ordonRoot);
	for (const id of wanted) {
		const rec = hist.get(id);
		if (rec) out.set(id, rec.status);
	}
	return out;
}

