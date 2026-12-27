/**
 * Member-side `get_task` ledger reading (called by the rack subprocess and exported standalone so unit tests can verify it directly).
 *
 * Access boundaries:
 * - the member's own open tasks (`own`)
 * - open tasks the member's manager delegated (`delegated`)
 * - the **direct parent task** of a member's open task (strictly one level up, read-only; settled historical parents included as a fallback;
 *   never grandparent tasks, sibling subtasks or tasks of other departments).
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PAUSE_STATE_FILE, WORKFLOW_HISTORY_REL, WORKTREE_INDEX_DIR_NAME, verificationFileRel, worktreeIndexFileRel } from "../project/state-paths.ts";
import { memberDirName, memberPathInside } from "../project/paths.ts";
import { loadRosterForRead } from "../team/team.ts";
import { actingVacantDeptsOfActor, isSameOrDescendantDepartmentLike } from "../team/dept-tree.ts";
import { deriveTaskTitle, normalizeLiteralPath, normalizeTaskTitle, resolveTaskGoal, REWORK_SECTION_MARKER, type TaskContract } from "../workflow/brief.ts";
import { readContainedDeliverableBody } from "../workflow/deliverable.ts";
import { formatDepartmentOutputsForReady, inspectDepartmentDeliveryUnits, runGit, type DepartmentDeliveryReport } from "../workflow/dept-unit-inspect.ts";
import { sanitizeWorktreeLandings, type WorktreeLandingRecord } from "../workflow/worktree-git-state.ts";
import {
	computeWorkflowContentDigest,
	isWorkflowVerificationStaleAfterSync,
	sanitizeStoredWorkflow,
	workflowHasMutableContent,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../workflow/graph-model.ts";
import { renderWorkflowGraph, renderWorkflowSummaryLine } from "../workflow/graph-render.ts";
import {
	aggregateDepartmentModules,
	formatMemberProfilesView,
	inspectMemberSessionContext,
	PROFILE_DIRECT_CHAIN_PREFIX,
	PROFILE_NOT_FOUND_PREFIX,
	readMemberProfilesFromRoot,
	type ProfileSubject,
} from "../workflow/member-profile.ts";
import { clipText, formatNumberedNotes, readRegularFileDetailedSync, readRegularFileSync, redactCommandSecrets, type RegularFileReadResult } from "../workflow/report.ts";
import {
	formatDependencySummary,
	normalizeDependencyBlockLenient,
	normalizeTaskDependenciesLenient,
	type TaskDependency,
	type TaskDependencyBlock,
} from "../workflow/task-deps.ts";
import { normalizeStoredPlan, planCounts, renderPlanTreeLines } from "../workflow/task-plan.ts";
import { formatVerificationBlock, normalizeVerificationLedgerLenient } from "../workflow/verification.ts";
import {
	collectWorkflowVerificationIds,
	renderAwaitingSettlementWorkflowsBlock,
	type SettlementWorkflowInput,
} from "../workflow/settlement-summary.ts";
import {
	buildCapabilitiesSnapshot,
	buildPoolSnapshot,
	collectActiveWorkflowOwners,
	computeOwnedWorkflowLoad,
	findTemporaryDepartmentAncestor,
	formatCapabilitiesText,
	serializeIntegrationPreviewForJson,
	serializeLiveWorkflowForJson,
	relOutputPath as projectRelativePath,
	type DescribeWorkflowSettlementOptions,
	type GetWfJsonCapabilities,
	type GetWfJsonDepartment,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonMember,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
	type GetWfJsonWorkflow,
	type LiveToolRegistrySnapshot,
} from "../workflow/wf-snapshot.ts";
import { previewWorktreeIntegration, resolveIntegrationPreviewPlan, unknownIntegrationPreview } from "../workflow/worktree-integration-preview.ts";
import type { GetWfDetailLevel, GetWfIncludeItem } from "../tools/wf-schema.ts";
import {
	buildWfChangeSnapshot,
	diffWfChangeSnapshots,
	formatWfChangesText,
	type WfChangeSnapshot,
	WfChangesTracker,
} from "../workflow/wf-changes.ts";
import {
	applyJsonMaxCharsBudget,
	applyTextMaxCharsBudget,
	buildNoIntegrableWorktreesAttachment,
	executeBatchWfJsonQuery,
	executeBatchWfTextQuery,
	executeSingleWfJsonQuery,
	executeSingleWfNodeJsonQuery,
	executeWfChangesJsonQuery,
	executeWfDefinitionQuery,
	formatIntegrationCoverageNote,
	normalizeGetWfDetail,
	normalizeGetWfMaxChars,
	normalizeRequestedWfIds,
	parseWfNodeTarget,
	partitionIntegrationCandidates,
	renderArchivedWorkflowDetailText,
	renderCompactOverviewText,
	renderCompactSingleWorkflowText,
	renderDiskManagerOrgOverviewText,
	renderSingleWfNodeText,
	validateWfIdSelection,
	type WfIntegrationCandidate,
} from "../workflow/wf-query-core.ts";
import {
	computeIntegrationDrift,
	createSettlementDriftBatchCache,
	type SettlementDriftBatchCache,
} from "../workflow/integration-drift.ts";
import {
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	probeWorktreeCleanState,
} from "../workflow/worktree-fingerprint.ts";
import { fastWorktreeConflictMarker, PROJECT_PATHS } from "../workflow/worktree-git-state.ts";
import {
	classifyWorkflowStepRow,
	computeActorReadScope,
	isMemberPausedFromDisk,
	parsePauseStateJson,
	resolveVisibleWorkflow,
	synthesizeMemberExecution,
	type ActorReadScope,
} from "../workflow/wf-read-model.ts";
import { projectRootFromStewardRoot } from "./member-cwd.ts";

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
function settledHistoryTaskIds(stewardRoot: string): ReadonlySet<string> {
	const legacy = loadDiskTaskHistoryFile(join(stewardRoot, "task-history.jsonl"));
	const current = loadDiskTaskHistoryFile(join(stewardRoot, "logs", "task-history.jsonl"));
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

export function readDiskTaskLedger(stewardRoot: string): DiskLedgerRead {
	const primaryPath = join(stewardRoot, "tasks.json");
	const legacyPath = join(stewardRoot, "assigned-tasks.json");
	let tasks: DiskTaskRecord[] = [];
	let version: 0 | 1 | 2 = 0;
	const migrated = new Set<string>();
	const primaryDiagnostics: string[] = [];
	if (existsSync(primaryPath)) {
		const primary = readStrictTaskLedger(primaryPath);
		if (!primary.ok) return { ok: false, path: primary.path, reason: primary.reason };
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
			const settled = settledHistoryTaskIds(stewardRoot);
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
	return { ok: true, tasks: tasks.map(normalizeDiskTaskRecord), diagnostics };
}

/**
 * Thin wrapper kept for older callers: `undefined` means `tasks.json` exists but cannot be read (truly corrupt).
 *
 * New code should use [`readDiskTaskLedger`] directly: this wrapper loses both "what broke" and the legacy diagnostics.
 */
export function loadDiskTaskRecords(stewardRoot: string): DiskTaskRecord[] | undefined {
	const read = readDiskTaskLedger(stewardRoot);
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

function findParentInHistory(stewardRoot: string, parentId: string): DiskHistoryParent | undefined {
	const wantedId = parentId.trim();
	if (!wantedId) return undefined;
	const current = loadDiskTaskHistoryFile(join(stewardRoot, "logs", "task-history.jsonl")).byId.get(wantedId);
	if (current) return current;
	return loadDiskTaskHistoryFile(join(stewardRoot, "task-history.jsonl")).byId.get(wantedId);
}

/**
 * Compute every vacant child department currently backstopped by an in-post manager (multi-level chains included).
 * Reused by the subprocess-side `get_task` and `wait({ tasks })` checks so an acting superior is not rejected by a local wait after receiving a taskId.
 */
export function actingVacantDeptsOf(stewardRoot: string, memberName: string, role: string): Set<string> {
	if (role !== "manager") return new Set<string>();
	try {
		// Normalized roster view (`readDiskTeamJson`) so legacy department aliases / roles match `loadTeam`.
		return actingVacantDeptsOfActor(readDiskTeamJson(stewardRoot), memberName, role);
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
	const target = typeof record.target === "string" ? record.target.trim() : "";
	if (target === memberName) return false;
	const assigner = typeof record.assigner === "string" ? record.assigner.trim() : "";
	if (assigner === memberName) return true;
	return typeof record.assignerDepartment === "string" && actingVacantDepts.has(record.assignerDepartment.trim());
}

/** Read running `bg_task` IDs owned by `ownerName` directly from `<stewardRoot>/bg-tasks.json` (strip-types safe, non-blocking). */
export function readDiskRunningBgTaskIds(
	stewardRoot: string,
	ownerName: string,
	generation?: number,
): Set<string> {
	const out = new Set<string>();
	const text = readRegularFileSync(join(stewardRoot, "bg-tasks.json"));
	if (text === undefined) return out;
	try {
		const raw = JSON.parse(text) as { tasks?: unknown };
		if (!Array.isArray(raw?.tasks)) return out;
		for (const item of raw.tasks) {
			if (!item || typeof item !== "object") continue;
			const rec = item as { id?: unknown; status?: unknown; owner?: unknown; ownerGeneration?: unknown };
			if (rec.status !== "running") continue;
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

/** Count currently running `bg_task` records from `<stewardRoot>/bg-tasks.json` (optionally filtered to `visibleOwners`). */
export function countDiskRunningBgTasks(
	stewardRoot: string,
	visibleOwners?: ReadonlySet<string>,
): number {
	const text = readRegularFileSync(join(stewardRoot, "bg-tasks.json"));
	if (text === undefined) return 0;
	try {
		const raw = JSON.parse(text) as { tasks?: unknown };
		if (!Array.isArray(raw?.tasks)) return 0;
		let count = 0;
		for (const item of raw.tasks) {
			if (!item || typeof item !== "object") continue;
			const rec = item as { status?: unknown; owner?: unknown };
			if (rec.status !== "running") continue;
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

/** Read v3 `workflows.json` directly from disk with explicit corruption/abnormality reporting for member-side `get_wf`. */
export function readDiskWorkflowsDetailed(stewardRoot: string): DiskWorkflowLedgerReadResult {
	const file = join(stewardRoot, "workflows.json");
	const read = readRegularFileDetailedSync(file);
	if (!read.ok) {
		if (read.reason === "missing") {
			return { ok: true, workflows: Object.create(null) as Record<string, GraphWorkflowRecord> };
		}
		return { ok: false, path: file, reason: `File read failed: ${describeReadFailure(read)}` };
	}
	if (read.text.trim().length === 0) {
		return { ok: false, path: file, reason: "File exists but is 0 bytes, leaving nothing to parse" };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(read.text) as unknown;
	} catch (error) {
		return { ok: false, path: file, reason: `invalid JSON (${(error as Error).message})` };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, path: file, reason: "root value is not an object" };
	}
	const obj = raw as { version?: unknown; workflows?: unknown };
	if (obj.version !== 3) {
		return { ok: false, path: file, reason: `unsupported version (${String(obj.version)})` };
	}
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) {
		return { ok: false, path: file, reason: "workflows field is not an object" };
	}
	const workflows = obj.workflows as Record<string, unknown>;
	const out = Object.create(null) as Record<string, GraphWorkflowRecord>;
	for (const [id, item] of Object.entries(workflows)) {
		if (!Object.hasOwn(workflows, id) || id === "__proto__" || id === "constructor" || id === "prototype") continue;
		const sanitized = sanitizeStoredWorkflow(item, id);
		if (sanitized.ok) out[id] = sanitized.workflow;
	}
	return { ok: true, workflows: out };
}

/** Read v3 `workflows.json` directly from disk for member-side `get_wf` and `checkMemberWait` (best-effort, fail-safe). */
export function readDiskWorkflows(stewardRoot: string): Record<string, GraphWorkflowRecord> {
	const res = readDiskWorkflowsDetailed(stewardRoot);
	return res.ok ? res.workflows : {};
}

function resolveDiskWorktreePath(stewardRoot: string, wtId: string | undefined): string | undefined {
	if (!wtId) return undefined;
	const safeSlug = wtId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	const indexFile = safeSlug ? join(stewardRoot, "worktree-index", `${safeSlug}.json`) : "";
	// Non-blocking read: a FIFO/special placeholder at the index entry counts as missing.
	const indexText = indexFile ? readRegularFileSync(indexFile) : undefined;
	if (indexText !== undefined) {
		try {
			const rec = JSON.parse(indexText) as { path?: unknown };
			if (typeof rec.path === "string" && rec.path.trim()) {
				const candidate = diskStatePathInside(stewardRoot, rec.path.trim());
				if (candidate && existsSync(candidate)) return candidate;
			}
		} catch {
			// Fall back to canonical team worktree directory below.
		}
	}
	const fallback = diskStatePathInside(stewardRoot, join(stewardRoot, "worktrees", wtId));
	return fallback && existsSync(fallback) ? fallback : undefined;
}

function readDiskWorkflowVerifications(
	stewardRoot: string,
	wf: GraphWorkflowRecord,
): Array<NonNullable<ReturnType<typeof normalizeVerificationLedgerLenient>>["entries"][number]> {
	const verEntries: Array<
		NonNullable<ReturnType<typeof normalizeVerificationLedgerLenient>>["entries"][number]
	> = [];
	for (const vid of collectWorkflowVerificationIds(wf)) {
		const vRel = verificationFileRel(vid);
		const vFile = vRel ? join(stewardRoot, vRel) : "";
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

function sampleDiskLiveDigest(
	stewardRoot: string,
	wf: GraphWorkflowRecord,
): string | null | undefined {
	if (!wf.worktreeId && !wf.contentRevisions?.length) return undefined;
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const membersRoot = join(stewardRoot, "members");
	const wtPath = wf.worktreeId ? resolveDiskWorktreePath(stewardRoot, wf.worktreeId) : undefined;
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

function formatDiskWorkflowDetail(
	wf: GraphWorkflowRecord,
	memberName: string,
	isOwner: boolean,
	stewardRoot: string,
	includeDeliverables = false,
	detail: GetWfDetailLevel = "standard",
): string {
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const membersRoot = join(stewardRoot, "members");
	const liveDigest = sampleDiskLiveDigest(stewardRoot, wf);
	if (detail === "compact") {
		return renderCompactSingleWorkflowText(wf, { liveDigest });
	}
	const lines: string[] = [renderWorkflowGraph(wf, liveDigest !== undefined ? { liveDigest } : {})];
	lines.push(
		`Owner: ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""} · Round: #${wf.round} (${wf.reworkCount} rework)${wf.parentWfId ? ` · Parent: ${wf.parentWfId}` : ""}`,
	);
	if (wf.contributors.length > 0) lines.push(`Writers: ${wf.contributors.join(", ")}`);
	if (wf.worktreeId) lines.push(`Worktree: ${wf.worktreeId}`);
	if (wf.baseSync) {
		if (wf.baseSync.conflictPending) {
			const files = wf.baseSync.conflicting?.length ? ` (${wf.baseSync.conflicting.join(", ")})` : "";
			lines.push(
				`Base sync: CONFLICT PENDING from ${wf.baseSync.branch}@${wf.baseSync.commit}${files} · prior round #${wf.baseSync.afterRound} checks stale`,
			);
		} else if (isWorkflowVerificationStaleAfterSync(wf)) {
			lines.push(
				`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit} after round #${wf.baseSync.afterRound} (prior round checks stale)`,
			);
		} else {
			lines.push(`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit}`);
		}
	}
	for (const id of wf.nodeOrder) {
		const n = wf.nodes[id];
		if (!n || (!n.outputSummary && !n.outputPath && !n.blockReason)) continue;
		const relPath = projectRelativePath(n.outputPath, projectRoot) ?? "";
		lines.push(`  [${id}] ${n.blockReason ? `BLOCKED: ${n.blockReason}` : n.outputSummary ?? ""}${relPath ? ` (${relPath})` : ""}`);
		const nodeRisks = [
			...(n.deliverableBrief?.risks ?? []),
			...(n.deliverableBrief?.remainingIssues ?? []),
		];
		for (const risk of nodeRisks) lines.push(`    - risk: ${risk}`);
	}
	if (includeDeliverables) {
		const delivBlocks: string[] = [];
		for (const id of wf.nodeOrder) {
			const n = wf.nodes[id];
			if (!n?.outputPath) continue;
			const body = readContainedDeliverableBody(membersRoot, n.outputPath);
			if (body) delivBlocks.push(`--- [${id}] ---\n${body}`);
		}
		if (delivBlocks.length > 0) {
			lines.push("", "[DELIVERABLES]", ...delivBlocks);
		}
	}
	if (wf.roundsHistory?.length) {
		lines.push(`Previous rounds: ${wf.roundsHistory.map((r) => `#${r.round} (${r.status})`).join(" -> ")}`);
	}
	if (typeof wf.board === "string" && wf.board.trim()) {
		const trimmedBoard = wf.board.trim();
		if (detail === "full" || trimmedBoard.length <= 240) {
			lines.push("", "[WORKFLOW BOARD]", trimmedBoard);
		} else {
			lines.push("", `[WORKFLOW BOARD] (${trimmedBoard.length} chars; pass detail="full" to expand)`);
		}
	}
	if (wf.notes && typeof wf.notes === "object") {
		const noteBlocks: string[] = [];
		let totalNoteChars = 0;
		let totalNotes = 0;
		for (const [targetName, entries] of Object.entries(wf.notes)) {
			if (!Object.hasOwn(wf.notes, targetName) || !Array.isArray(entries)) continue;
			if (!isOwner && targetName !== memberName) continue;
			const clean = entries.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (clean.length === 0) continue;
			const formatted = formatNumberedNotes(clean);
			totalNoteChars += formatted.length;
			totalNotes += clean.length;
			noteBlocks.push(`- ${targetName}:\n${formatted}`);
		}
		if (noteBlocks.length > 0) {
			if (detail === "full" || totalNoteChars <= 240) {
				lines.push("", "[WORKFLOW NOTES]", ...noteBlocks);
			} else {
				lines.push(
					"",
					`[WORKFLOW NOTES] (${noteBlocks.length} ${noteBlocks.length === 1 ? "target" : "targets"}, ${totalNotes} ${totalNotes === 1 ? "note" : "notes"}; pass detail="full" to expand)`,
				);
			}
		}
	}
	const verEntries = readDiskWorkflowVerifications(stewardRoot, wf);
	if (verEntries.length > 0) {
		const wtPath = resolveDiskWorktreePath(stewardRoot, wf.worktreeId ?? wf.id);
		const liveFp = wtPath ? computeWorktreeContentFingerprint(wtPath) : undefined;
		const verBlock = formatVerificationBlock({
			entries: verEntries,
			...(liveFp ? { liveFingerprint: liveFp } : {}),
			collapseStale: detail !== "full",
		});
		if (verBlock) lines.push("", verBlock);
	}
	return lines.join("\n");
}

function readDiskWorktreeIndexEntry(
	stewardRoot: string,
	wtId: string,
): { taskId?: string; kind?: string; department?: string; root?: string; path?: string; branch?: string; base?: string; parentPath?: string } | undefined {
	const rel = worktreeIndexFileRel(wtId);
	if (!rel) return undefined;
	const text = readRegularFileSync(join(stewardRoot, rel));
	if (text === undefined) return undefined;
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		// Worktree/department `path` and `parentPath` must resolve via real path inside the team state root (Host
		// `loadWorktreesDetailed` drops escaping member worktrees), so settlement diff/fingerprint probes and integration
		// previews never read or run git against an outside repository. `root` is different: a real record stores the
		// project repository root, which legitimately lives outside the team state, so it is validated against the
		// trusted project root derived from the steward-root context instead.
		const containedPath = (value: unknown): string | undefined =>
			typeof value === "string" && value.trim() ? diskStatePathInside(stewardRoot, value.trim()) : undefined;
		const path = containedPath(parsed.path);
		const parentPath = containedPath(parsed.parentPath);
		const root = resolveDiskIndexProjectRoot(stewardRoot, parsed.root);
		return {
			...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
			...(typeof parsed.kind === "string" ? { kind: parsed.kind } : {}),
			...(typeof parsed.department === "string" ? { department: parsed.department } : {}),
			...(root ? { root } : {}),
			...(path ? { path } : {}),
			...(typeof parsed.branch === "string" ? { branch: parsed.branch } : {}),
			...(typeof parsed.base === "string" ? { base: parsed.base } : {}),
			...(parentPath ? { parentPath } : {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * Resolve a worktree-index `root` against the trusted project root taken from the steward-root context
 * (`projectRootFromStewardRoot`): a recorded root is kept only when it is that project root or a real repository root
 * containing it (`worktree.ts` records `repoRoot(anchor)`); a missing/escaping/arbitrary path falls back to the trusted
 * project root. This keeps the default-team / boss-direct workflow settlement drift working (its `driftTargetDir`
 * falls back to `root`) without trusting index data for the repository location.
 */
function resolveDiskIndexProjectRoot(stewardRoot: string, rawRoot: unknown): string | undefined {
	const trusted = projectRootFromStewardRoot(stewardRoot);
	const candidate = typeof rawRoot === "string" && rawRoot.trim() ? resolve(stewardRoot, rawRoot.trim()) : undefined;
	if (candidate) {
		try {
			const candidateReal = realpathSync(candidate);
			if (!trusted) return candidate;
			const trustedReal = realpathSync(trusted);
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

function canonicalDiskPath(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function findDiskDeptWorktreeInfo(
	stewardRoot: string,
	deptName: string,
): { taskId?: string; path: string; branch?: string } | undefined {
	const clean = deptName.trim();
	if (!clean) return undefined;
	const indexDir = join(stewardRoot, WORKTREE_INDEX_DIR_NAME);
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
			const contained = wtPath ? diskStatePathInside(stewardRoot, wtPath) : undefined;
			if (dept === clean && contained && existsSync(contained)) {
				return { ...(taskId ? { taskId } : {}), path: contained, ...(branch ? { branch } : {}) };
			}
		} catch {
			// Skip unreadable entries.
		}
	}
	return undefined;
}

function resolveDiskDepartmentWorktreeIdForWorkflow(
	stewardRoot: string,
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
			const info = findDiskDeptWorktreeInfo(stewardRoot, meta.department.trim());
			if (info?.taskId) return info.taskId;
		}
	}
	return undefined;
}

function findDiskDeptWorktreePath(stewardRoot: string, deptName: string): string | undefined {
	return findDiskDeptWorktreeInfo(stewardRoot, deptName)?.path;
}

function readDiskWorkflowHistoryMap(stewardRoot: string): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	return loadDiskWorkflowHistoryMap(stewardRoot);
}

interface DiskSettlementQueryContext {
	driftBatch: SettlementDriftBatchCache;
	deptWtPathCache: Map<string, string | undefined>;
	gitRepoCache: Map<string, boolean>;
}

function createDiskSettlementQueryContext(): DiskSettlementQueryContext {
	return {
		driftBatch: createSettlementDriftBatchCache(),
		deptWtPathCache: new Map(),
		gitRepoCache: new Map(),
	};
}

function isDiskProjectInGitRepo(projectRoot: string | undefined, qctx: DiskSettlementQueryContext): boolean {
	if (!projectRoot) return false;
	const cached = qctx.gitRepoCache.get(projectRoot);
	if (cached !== undefined) return cached;
	const inGit = runGit(projectRoot, ["rev-parse", "--show-toplevel"]).status === 0;
	qctx.gitRepoCache.set(projectRoot, inGit);
	return inGit;
}

function isDiskNonReadOnlyManager(diskTeam: DiskTeamJson, node: GraphNodeRecord): boolean {
	if (node.kind !== "agent" || node.readOnly) return false;
	const rawWho = (node.assignedMember ?? node.target ?? "").trim();
	if (!rawWho) return false;
	const members = diskTeam.members ?? {};
	const direct = Object.hasOwn(members, rawWho) ? members[rawWho] : undefined;
	if (direct) return direct.role === "manager";
	const lower = rawWho.toLowerCase();
	for (const [name, meta] of Object.entries(members)) {
		if (!meta) continue;
		if (name.toLowerCase() === lower || meta.codename?.trim().toLowerCase() === lower) {
			return meta.role === "manager";
		}
	}
	return false;
}

function buildDiskSettlementPrediction(
	stewardRoot: string,
	diskTeam: DiskTeamJson,
	wf: GraphWorkflowRecord,
	qctx: DiskSettlementQueryContext,
	projectRoot: string | undefined,
	departmentWorktreeId?: string,
	runBaseCwd?: string,
): DescribeWorkflowSettlementOptions {
	const resolvedBase =
		runBaseCwd ??
		(wf.ownerDepartment?.trim() ? findDiskDeptWorktreePath(stewardRoot, wf.ownerDepartment.trim()) : undefined) ??
		projectRoot;
	return {
		inGitRepo: isDiskProjectInGitRepo(projectRoot, qctx),
		isNonReadOnlyManager: (node) => isDiskNonReadOnlyManager(diskTeam, node),
		...(resolvedBase ? { runBaseCwd: resolvedBase } : {}),
		...(departmentWorktreeId ? { departmentWorktreeId } : {}),
	};
}

/** Bounded untracked-file line/binary stats: same rule as Host `inspectUntrackedFileStats` (`src/workflow/worktree-show.ts`). */
function inspectDiskUntrackedFileStats(dir: string, relPath: string): { added: number; binary: boolean } {
	try {
		const abs = join(dir, relPath);
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) return { added: 1, binary: false };
		if (!st.isFile()) return { added: 0, binary: false };
		if (st.size === 0) return { added: 0, binary: false };
		// Bound disk read for untracked line-counting to 256 KB so multi-MB binaries never stall settlement queries.
		if (st.size > 256 * 1024) return { added: 0, binary: true };
		const buf = readFileSync(abs);
		if (buf.includes(0)) return { added: 0, binary: true };
		const text = buf.toString("utf8");
		const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
		return { added: lines, binary: false };
	} catch {
		return { added: 0, binary: false };
	}
}

/**
 * Host-compatible live worktree diff summary (`files`/`added`/`deleted`/`binary`/`touchedFiles`).
 *
 * Mirrors `summarizeWorktreeDiffStat` behind `summarizeDeliverWorktreeDiff` (`src/workflow/worktree-show.ts`) — same
 * git flags (`--no-ext-diff --no-textconv --no-renames`), same untracked collection (`status --porcelain -z
 * --untracked-files=all`), same `PROJECT_PATHS` filter. That Host module cannot be imported here: its `.js`
 * relative value-import chain would break the rack source direct-run strip-types red line, so this module keeps the
 * equivalent calculation to stop Host and Rack settlement diff diverging.
 */
function summarizeDiskSettlementDiff(
	dir: string,
	ref: string,
	cleanWorkingTree: boolean,
): { files: number; added: number; deleted: number; binary?: number; touchedFiles: string[] } | undefined {
	let untracked: string[] = [];
	if (!cleanWorkingTree) {
		const status = runGit(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
		if (status.status === 0) {
			untracked = status.stdout
				.split("\0")
				.filter((item) => item.startsWith("?? "))
				.map((item) => item.slice(3));
		}
	}
	const numstat = runGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ref, "--", ...PROJECT_PATHS]);
	const numstatOk = numstat.status === 0;
	// A failed diff with no untracked file yields no summary (caller falls back to the recorded deliverable stat).
	if (!numstatOk && untracked.length === 0) return undefined;
	const seen = new Set<string>();
	let added = 0;
	let deleted = 0;
	let binary = 0;
	if (numstatOk && numstat.stdout) {
		for (const token of numstat.stdout.split("\0")) {
			if (!token) continue;
			const parts = token.split("\t");
			if (parts.length < 3) continue;
			const addedRaw = parts[0] ?? "";
			const deletedRaw = parts[1] ?? "";
			const filePath = normalizeLiteralPath(parts.slice(2).join("\t"));
			if (!filePath || seen.has(filePath)) continue;
			seen.add(filePath);
			if (addedRaw === "-" || deletedRaw === "-") {
				binary += 1;
			} else {
				added += Math.max(0, Number.parseInt(addedRaw, 10) || 0);
				deleted += Math.max(0, Number.parseInt(deletedRaw, 10) || 0);
			}
		}
	}
	for (const rawFilePath of untracked) {
		const filePath = normalizeLiteralPath(rawFilePath);
		if (!filePath || seen.has(filePath)) continue;
		seen.add(filePath);
		const info = inspectDiskUntrackedFileStats(dir, rawFilePath);
		if (info.binary) binary += 1;
		else added += info.added;
	}
	return {
		files: seen.size,
		added,
		deleted,
		...(binary > 0 ? { binary } : {}),
		touchedFiles: [...seen],
	};
}

function buildDiskSettlementWorkflowInput(
	stewardRoot: string,
	wf: GraphWorkflowRecord,
	diskTeam: DiskTeamJson,
	allTasks: readonly DiskTaskRecord[] = [],
	ctx?: DiskSettlementQueryContext,
): SettlementWorkflowInput {
	const qctx = ctx ?? createDiskSettlementQueryContext();
	const verEntries = readDiskWorkflowVerifications(stewardRoot, wf);
	const wtId = wf.worktreeId ?? wf.id;
	const wtEntry = readDiskWorktreeIndexEntry(stewardRoot, wtId);
	const wtPath =
		wtEntry?.path?.trim() && wtEntry.kind !== "department" && existsSync(wtEntry.path)
			? wtEntry.path
			: resolveDiskWorktreePath(stewardRoot, wtId);
	const probe = wtPath ? probeWorktreeCleanState(wtPath) : undefined;
	const liveFingerprint =
		wtPath && verEntries.length > 0
			? computeWorktreeContentFingerprint(wtPath, probe ? { headSha: probe.headSha, clean: probe.clean } : undefined)
			: undefined;
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const membersRoot = join(stewardRoot, "members");
	let liveContentDigest: string | undefined;
	let contentDigestUnreadable = false;
	if (wtPath && wtEntry?.kind !== "department") {
		liveContentDigest = computeWorktreeContentDigest(
			wtPath,
			probe ? { headSha: probe.headSha, clean: probe.clean } : undefined,
		);
		if (!liveContentDigest && wf.worktreeId) {
			contentDigestUnreadable = true;
		}
	} else if (wf.worktreeId) {
		contentDigestUnreadable = true;
	} else if (workflowHasMutableContent(wf)) {
		liveContentDigest = computeWorkflowContentDigest(wf, {
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
		});
	}

	const deptLookupKey = wtEntry?.department?.trim() || wf.ownerDepartment?.trim() || "";
	const getDeptWtPath = (): string | undefined => {
		if (!deptLookupKey) return undefined;
		if (qctx.deptWtPathCache.has(deptLookupKey)) return qctx.deptWtPathCache.get(deptLookupKey);
		const found = findDiskDeptWorktreePath(stewardRoot, deptLookupKey);
		qctx.deptWtPathCache.set(deptLookupKey, found);
		return found;
	};
	const driftTargetDir =
		wtPath && wtEntry?.kind !== "department"
			? (wtEntry?.parentPath?.trim() && existsSync(wtEntry.parentPath.trim())
					? wtEntry.parentPath.trim()
					: (getDeptWtPath() ??
						(wtEntry?.root?.trim() && existsSync(wtEntry.root.trim()) ? wtEntry.root.trim() : undefined)))
			: undefined;
	const baseBranch = wtEntry?.base?.trim() || undefined;
	const baseInfo = driftTargetDir ? qctx.driftBatch.resolveBase(driftTargetDir, baseBranch) : undefined;
	const wtMergeBase =
		driftTargetDir && probe?.headSha && baseInfo?.currentBaseSha
			? qctx.driftBatch.mergeBase(driftTargetDir, probe.headSha, baseInfo.currentBaseSha)
			: undefined;

	let diff: SettlementWorkflowInput["diff"];
	if (wtPath && wtEntry?.kind !== "department" && (wtMergeBase || baseBranch)) {
		const summary = summarizeDiskSettlementDiff(wtPath, wtMergeBase || baseBranch!, probe?.clean === true);
		if (summary) {
			diff = {
				files: summary.files,
				added: summary.added,
				deleted: summary.deleted,
				...(summary.binary ? { binary: summary.binary } : {}),
				...(summary.touchedFiles.length > 0 ? { touchedFiles: summary.touchedFiles } : {}),
			};
		}
	}
	if (!diff && allTasks.length > 0) {
		const stepStats = allTasks
			.filter((t) => t.workflowId === wf.id && t.deliverableDiffStat)
			.map((t) => t.deliverableDiffStat!);
		if (stepStats.length > 0) {
			const latest = stepStats[stepStats.length - 1]!;
			diff = {
				files: typeof latest.files === "number" ? latest.files : 0,
				added: typeof latest.added === "number" ? latest.added : 0,
				deleted: typeof latest.deleted === "number" ? latest.deleted : 0,
				...(typeof latest.binary === "number" && latest.binary > 0 ? { binary: latest.binary } : {}),
			};
		}
	}

	const drift =
		wtPath && driftTargetDir
			? computeIntegrationDrift({
					worktreePath: wtPath,
					targetDir: driftTargetDir,
					...(baseBranch ? { baseBranch } : {}),
					...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
					precomputed: {
						...(baseInfo?.resolvedBranch ? { resolvedBranch: baseInfo.resolvedBranch } : {}),
						...(baseInfo?.currentBaseSha ? { currentBaseSha: baseInfo.currentBaseSha } : {}),
						...(probe?.headSha ? { wtHead: probe.headSha } : {}),
						...(wtMergeBase ? { wtMergeBase } : {}),
						getBaseChangedFiles: (eff, curr) => qctx.driftBatch.getBaseChangedFiles(driftTargetDir, eff, curr),
					},
				})
			: undefined;

	const rawMembers = diskTeam.members ?? {};
	return {
		wf,
		...(projectRoot ? { projectRoot } : {}),
		formatMember: (name: string) => {
			if (name === "boss") return "boss";
			const codename = rawMembers[name]?.codename?.trim();
			return codename ? `${codename}(${name})` : name;
		},
		...(diff ? { diff } : {}),
		...(drift
			? {
					drift: {
						aheadCommits: drift.aheadCommits,
						diverged: drift.diverged,
						overlappingFiles: drift.overlappingFiles,
						summary: drift.summary,
					},
				}
			: {}),
		...(verEntries.length > 0 ? { verificationEntries: verEntries } : {}),
		...(liveFingerprint ? { liveFingerprint } : {}),
		...(liveContentDigest ? { liveContentDigest } : {}),
		...(contentDigestUnreadable ? { contentDigestUnreadable: true } : {}),
		...(() => {
			const deptWtId = resolveDiskDepartmentWorktreeIdForWorkflow(stewardRoot, diskTeam, wf);
			const runBaseCwd =
				wtPath && wtEntry?.kind !== "department"
					? wtPath
					: (getDeptWtPath() ?? projectRoot);
			const settlementPrediction = buildDiskSettlementPrediction(
				stewardRoot,
				diskTeam,
				wf,
				qctx,
				projectRoot,
				deptWtId,
				runBaseCwd,
			);
			return {
				...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
				settlementPrediction,
			};
		})(),
	};
}

function inspectDiskSubDeptDeliveryReport(
	stewardRoot: string,
	myDept: string,
	subDeptName: string,
	wfHistory: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
): DepartmentDeliveryReport | undefined {
	const indexDir = join(stewardRoot, WORKTREE_INDEX_DIR_NAME);
	let entries: string[];
	try {
		entries = readdirSync(indexDir);
	} catch {
		return undefined;
	}
	let subRec:
		| { taskId: string; path: string; branch: string; parentPath?: string; landings?: WorktreeLandingRecord[] }
		| undefined;
	let ownDeptPath: string | undefined;
	for (const file of entries) {
		if (!file.endsWith(".json")) continue;
		const text = readRegularFileSync(join(indexDir, file));
		if (text === undefined) continue;
		try {
			const parsed = JSON.parse(text) as Record<string, unknown>;
			if (parsed.kind !== "department") continue;
			const dept = typeof parsed.department === "string" ? parsed.department.trim() : "";
			// Same state-root real-path containment as `readDiskWorktreeIndexEntry` (escaping department worktrees are ignored).
			const wtPathRaw = typeof parsed.path === "string" ? parsed.path.trim() : "";
			const wtPath = wtPathRaw ? (diskStatePathInside(stewardRoot, wtPathRaw) ?? "") : "";
			const parentPathRaw = typeof parsed.parentPath === "string" ? parsed.parentPath.trim() : "";
			const parentPath = parentPathRaw ? diskStatePathInside(stewardRoot, parentPathRaw) : undefined;
			if (dept === subDeptName) {
				const branch = typeof parsed.branch === "string" ? parsed.branch.trim() : "";
				const taskId = typeof parsed.taskId === "string" ? parsed.taskId.trim() : "";
				const landings = sanitizeWorktreeLandings(parsed.landings);
				if (branch && wtPath) {
					subRec = {
						taskId: taskId || `dept-${subDeptName}`,
						path: wtPath,
						branch,
						...(parentPath ? { parentPath } : {}),
						...(landings.length > 0 ? { landings } : {}),
					};
				}
			} else if (myDept && dept === myDept && wtPath && existsSync(wtPath)) {
				ownDeptPath = wtPath;
			}
		} catch {
			// Skip unreadable entries.
		}
	}
	if (!subRec?.branch || !ownDeptPath || !subRec.parentPath) return undefined;
	if (canonicalDiskPath(subRec.parentPath) !== canonicalDiskPath(ownDeptPath)) return undefined;
	return inspectDepartmentDeliveryUnits({
		targetDir: ownDeptPath,
		deptRecord: subRec,
		departmentName: subDeptName,
		wfHistory,
	});
}

function collectDiskSubDeptDeliveryReports(
	stewardRoot: string,
	actorScope: ActorReadScope,
): DepartmentDeliveryReport[] {
	if (!actorScope.isManager || !actorScope.ownerDept || actorScope.directChildDepts.length === 0) return [];
	const wfHistory = readDiskWorkflowHistoryMap(stewardRoot);
	const reports: DepartmentDeliveryReport[] = [];
	for (const d of actorScope.directChildDepts) {
		const rep = inspectDiskSubDeptDeliveryReport(stewardRoot, actorScope.ownerDept, d.name, wfHistory);
		if (rep?.ok && rep.readyUnits.length > 0) reports.push(rep);
	}
	return reports;
}

function formatDiskWorkflowReadyOrDecisions(
	wfs: readonly GraphWorkflowRecord[],
	heading: "[READY]" | "[DECISIONS]",
	stewardRoot: string,
	diskTeam: DiskTeamJson = {},
	allTasks: readonly DiskTaskRecord[] = [],
): string {
	const awaiting = wfs.filter((w) => w.status === "awaiting_settlement");
	const blocked = wfs.filter((w) => w.status === "blocked");
	const running = wfs.filter((w) => w.status === "running");
	if (awaiting.length === 0 && blocked.length === 0 && running.length === 0) return "";
	const lines: string[] = [heading];
	if (awaiting.length > 0) {
		lines.push(
			...renderAwaitingSettlementWorkflowsBlock(
				(() => {
					const diskSettlementCtx = createDiskSettlementQueryContext();
					return awaiting.map((wf) => buildDiskSettlementWorkflowInput(stewardRoot, wf, diskTeam, allTasks, diskSettlementCtx));
				})(),
			),
		);
	}
	if (blocked.length > 0) {
		lines.push(`BLOCKED (${blocked.length})`);
		for (const wf of blocked) {
			const bNode = Object.values(wf.nodes).find((n) => n.state === "blocked");
			lines.push(`  ${wf.id}${wf.name ? `  ${wf.name}` : ""}  ${bNode?.blockReason ? clipText(bNode.blockReason, 80, "…") : "blocked"}`);
		}
	}
	if (running.length > 0) lines.push(`IN PROGRESS (${running.length}): ${running.map((w) => w.id).join(", ")}`);
	return lines.join("\n");
}

/**
 * Merge the owned-workflow summary into the standalone task-level queue of one section.
 *
 * The standalone renderer already prints the section header and the queue body; the merged output keeps exactly one
 * header, rendering the task queue body first and the workflow summary after it (same layout as the host-side `get_wf`
 * merge in `graph-engine.ts`), so a running/blocked/awaiting workflow never drops the manager's delegated task rows.
 * With no workflow summary the task queue text is returned untouched.
 */
function mergeDiskWorkflowQueue(
	heading: "[READY]" | "[DECISIONS]",
	wfBlock: string,
	queueBlock: string,
	deptOutputsBlock = "",
): string {
	if (!wfBlock && !deptOutputsBlock) return queueBlock;
	const dropHeading = (text: string): string => {
		const lines = text.split("\n");
		if (lines[0] === heading) lines.shift();
		return lines.join("\n").trim();
	};
	const blocks = [dropHeading(queueBlock), dropHeading(wfBlock), deptOutputsBlock].filter(Boolean);
	return blocks.length > 0 ? `${heading}\n${blocks.join("\n\n")}` : heading;
}

/**
 * Sole prefix of the member-side `get_wf` receipt when an explicit id does not match.
 *
 * The tool entry (`src/tools/member/get-task.ts`) marks the receipt as failed (`isError`) based on this prefix:
 * without an error marker the model would treat "no open task you can view" as a success.
 */
export const MEMBER_TASK_NOT_FOUND_PREFIX = "No unclosed tasks you can view: ";
/**
 * Prefix for the receipt when the member-side ledger exists but cannot be read (zero bytes / bad JSON).
 *
 * The tool entry (`src/tools/member/get-task.ts`) marks `isError` based on it: a corrupt read must not be reported as "no tasks",
 * or members would mistake a broken ledger for upstream never having assigned them work.
 */
export const MEMBER_TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";
export const MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX = "Workflow ledger corrupted";

const DISK_DELIVERABLE_HEADING_RE = /^#{1,6}\s+(?:summary|problem|rework\s*response|approach|changes|verification|risks)\s*$/i;

function cleanDiskReadyLine(raw: unknown, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const collapsed = redactCommandSecrets(raw)
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return undefined;
	return clipText(collapsed, maxChars, "…");
}

function compactDiskReadySnippet(raw: unknown, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const lines = redactCommandSecrets(raw)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !DISK_DELIVERABLE_HEADING_RE.test(line))
		.map((line) => line.replace(/^[-*•]+\s+/, "").replace(/^#{1,6}\s+/, "").trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	return clipText(lines[0]!.replace(/\s+/g, " "), maxChars, "…");
}

function resolveDiskTaskWorktreeConflict(
	stewardRoot: string,
	taskId: string,
	memberDir?: string,
): string | undefined {
	const rel = worktreeIndexFileRel(taskId);
	const indexFile = rel ? join(stewardRoot, rel) : "";
	// Non-blocking read: a FIFO/special placeholder at the index entry counts as missing.
	const indexText = indexFile ? readRegularFileSync(indexFile) : undefined;
	if (indexText !== undefined) {
		try {
			const rec = JSON.parse(indexText) as { path?: unknown; kind?: unknown };
			if (rec.kind === "department") return undefined;
			if (typeof rec.path === "string" && rec.path.trim()) {
				const candidate = diskStatePathInside(stewardRoot, rec.path.trim());
				if (candidate && existsSync(candidate)) return fastWorktreeConflictMarker(candidate);
			}
		} catch {
			// Best-effort conflict inspection must never block get_task.
		}
	}
	if (memberDir) {
		const candidate = diskMemberPathInside(stewardRoot, join(memberDir, "worktrees", taskId));
		if (candidate && existsSync(candidate)) return fastWorktreeConflictMarker(candidate);
	}
	return undefined;
}

/**
 * A member-scoped path that must stay real-path inside the team's `members/` root (mirrors Host
 * `memberScopedPath`/`pathWithinMembers`): a leaf or parent symlink pointing outside the team state returns
 * `undefined`, so a disk-side read treats the file/directory as absent instead of following it.
 */
function diskMemberPathInside(stewardRoot: string, candidate: string): string | undefined {
	return memberPathInside({ root: stewardRoot, members: join(stewardRoot, "members") }, candidate) ? candidate : undefined;
}

/**
 * A worktree-index path that must stay real-path inside the team state root (mirrors Host `loadWorktreesDetailed`'s
 * `pathWithinState` + member containment): an entry whose directory is a symlink pointing outside the team state is
 * dropped, so a disk-side conflict/fingerprint probe never reads `.git`/`MERGE_HEAD` from outside the team state.
 */
function diskStatePathInside(stewardRoot: string, candidate: string): string | undefined {
	try {
		const stateReal = realpathSync(stewardRoot);
		const resolved = resolve(stewardRoot, candidate);
		const candidateReal = realpathSync(resolved);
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
function readDiskTeamJson(stewardRoot: string): DiskTeamJson {
	const paths = {
		root: stewardRoot,
		team: join(stewardRoot, "team.json"),
		members: join(stewardRoot, "members"),
		projectRoot: projectRootFromStewardRoot(stewardRoot) ?? stewardRoot,
		teamName: basename(stewardRoot),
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
function createDiskMemberDirResolver(stewardRoot: string, diskTeam: DiskTeamJson): (name: string) => string | undefined {
	const membersRoot = join(stewardRoot, "members");
	const rosterPaths = { root: stewardRoot, members: membersRoot };
	const cache = new Map<string, string | undefined>();
	return (name: string): string | undefined => {
		if (cache.has(name)) return cache.get(name);
		const record = diskTeam.members?.[name];
		let dir: string | undefined;
		if (record) {
			const sessionFile = typeof record.sessionFile === "string" && record.sessionFile.trim() ? record.sessionFile.trim() : "";
			if (sessionFile) {
				const candidate = dirname(resolve(stewardRoot, sessionFile));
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

function formatDiskAge(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1_000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ""}`;
	const hr = Math.floor(min / 60);
	return `${hr}h${min % 60 ? `${min % 60}m` : ""}`;
}

function formatDiskReadyQueue(stewardRoot: string, delegated: readonly DiskTaskRecord[]): string {
	if (delegated.length === 0) return "[READY]\n(no tasks awaiting acceptance or blocked)";
	const diskTeam = readDiskTeamJson(stewardRoot);
	const members = diskTeam.members ?? {};
	const memberDirOf = createDiskMemberDirResolver(stewardRoot, diskTeam);

	const statusCache = new Map<string, { state?: string; taskId?: string; note?: string } | undefined>();
	const statusOf = (name: string): { state?: string; taskId?: string; note?: string } | undefined => {
		if (statusCache.has(name)) return statusCache.get(name);
		let status: { state?: string; taskId?: string; note?: string } | undefined;
		const memberDir = memberDirOf(name);
		const file = memberDir ? diskMemberPathInside(stewardRoot, join(memberDir, "status.json")) : undefined;
		if (file) {
			// Non-blocking read: a FIFO/special placeholder at status.json counts as no status.
			const statusText = readRegularFileSync(file);
			if (statusText !== undefined) {
				try {
					const parsed = JSON.parse(statusText) as { state?: unknown; taskId?: unknown; note?: unknown };
					status = {
						...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
						...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
						...(typeof parsed.note === "string" ? { note: parsed.note } : {}),
					};
				} catch {
					// Best-effort status read.
				}
			}
		}
		statusCache.set(name, status);
		return status;
	};

	const blocked: Array<{ line: string; priority: number; createdAt: number }> = [];
	const accept: Array<{ line: string; createdAt: number }> = [];
	const reviewing: Array<{ line: string; createdAt: number }> = [];
	const waitingDeps: Array<{ line: string; createdAt: number }> = [];

	const activeReviewsBySubject = new Map<string, DiskTaskRecord[]>();
	for (const rec of delegated) {
		const subjectId = typeof rec.reviewOf === "string" ? rec.reviewOf.trim() : "";
		if (!subjectId) continue;
		const rState = rec.state ?? "active";
		if ((rState !== "active" && rState !== "queued") || rec.reportedDone === true) continue;
		let list = activeReviewsBySubject.get(subjectId);
		if (!list) {
			list = [];
			activeReviewsBySubject.set(subjectId, list);
		}
		list.push(rec);
	}
	const nowMs = Date.now();
	const VERDICT_PREFIX_RE =
		/^(?:changes[\s_-]+required|needs[\s_-]+changes|request(?:ed)?[\s_-]+changes|rejected|not[\s_-]+accepted|gaps[\s_-]+found|missing[\s_-]+gaps|accepted|approved|lgtm|pass(?:ed)?|fail(?:ed)?|需修改|需要修改|打回|不通过|存在缺口|发现缺口|审查通过|验收通过|通过)\s*[:：\-—–·]?\s*/i;

	const workflows = readDiskWorkflows(stewardRoot);
	for (const rec of delegated) {
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const target = typeof rec.target === "string" ? rec.target.trim() : "";
		if (!taskId || !target) continue;
		const state = rec.state ?? "active";
		const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const cls = classifyWorkflowStepRow(rec, wfId ? workflows[wfId] : undefined);
		if (cls.suppressedFromQueues) continue;
		const isAutoClosingTask =
			(typeof rec.reviewOf === "string" && rec.reviewOf.trim() !== "") ||
			Boolean(wfId) ||
			members[target]?.role === "explorer";
		if (isAutoClosingTask && state === "pending_review" && rec.reportedDone === true && !cls.isFailedPending) {
			continue;
		}
		const label =
			cleanDiskReadyLine(rec.title, 28) ??
			cleanDiskReadyLine(resolveTaskGoal(rec) || rec.text, 28);
		const memberInfo = members[target];
		const conflict = resolveDiskTaskWorktreeConflict(stewardRoot, taskId, memberDirOf(target));
		const liveStatus = statusOf(target);
		const stalledNote =
			(liveStatus?.state === "stuck" || liveStatus?.state === "dead") &&
			(!liveStatus.taskId || liveStatus.taskId === taskId)
				? liveStatus.note?.trim() || (liveStatus.state === "dead" ? "process exited" : "no progress")
				: undefined;

		if (rec.waitingDependency === true) {
			const depBlock = normalizeDependencyBlockLenient(rec.dependencyBlock);
			if (depBlock) {
				const reason = cleanDiskReadyLine(depBlock.reason, 60) ?? "upstream dependency blocked";
				const cols = [taskId, target, ...(label ? [label] : []), `dependency blocked: ${reason}`];
				blocked.push({ line: `  ${cols.join("  ")}`, priority: 1, createdAt });
			} else {
				const deps = normalizeTaskDependenciesLenient(rec.dependsOn);
				if (deps) {
					waitingDeps.push({ line: `  ${taskId} -> ${formatDependencySummary(deps)}`, createdAt });
				}
			}
			continue;
		}

		let blockReason: string | undefined;
		let priority = 99;
		if (conflict) {
			blockReason = `git conflict (${conflict})`;
			priority = 0;
		} else if (cls.isFailedPending) {
			blockReason = compactDiskReadySnippet(rec.lastReportText, 60) ?? "turn failed";
			priority = 1;
		} else if ((state === "active" || state === "queued") && typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()) {
			const note = cleanDiskReadyLine(rec.lastBlockerText, 60);
			if (note) {
				blockReason = `blocker: ${note}`;
				priority = 2;
			}
		} else if ((state === "active" || state === "queued") && rec.reportedDone !== true && stalledNote) {
			const note = cleanDiskReadyLine(stalledNote, 60);
			if (note) {
				blockReason = `stalled: ${note}`;
				priority = 3;
			}
		}

		if (blockReason) {
			const cols = [taskId, target, ...(label ? [label] : []), blockReason];
			blocked.push({ line: `  ${cols.join("  ")}`, priority, createdAt });
			continue;
		}

		if (state === "pending_review") {
			const versionTag =
				typeof rec.deliverableVersion === "number" && rec.deliverableVersion >= 1
					? `v${Math.floor(rec.deliverableVersion)}`
					: typeof rec.reworkCount === "number" && rec.reworkCount >= 1
						? `r${Math.floor(rec.reworkCount)}`
						: undefined;
			const activeReviews = activeReviewsBySubject.get(taskId);
			if (activeReviews && activeReviews.length > 0) {
				const reviewerTag = activeReviews
					.slice(0, 2)
					.map((r) => {
						const started = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : nowMs;
						return `${r.target ?? "?"} · ${formatDiskAge(nowMs - started)}`;
					})
					.join(", ") + (activeReviews.length > 2 ? `, +${activeReviews.length - 2}` : "");
				const cols = [
					taskId,
					target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					reviewerTag,
				];
				reviewing.push({ line: `  ${cols.join("  ")}`, createdAt });
				continue;
			}

			const rv = rec.reviewVerdict;
			const liveVerdict =
				rv &&
				typeof rv.status === "string" &&
				typeof rv.reviewer === "string" &&
				rv.reviewer.trim() &&
				(rv.forVersion === undefined || rec.deliverableVersion === undefined || rv.forVersion === rec.deliverableVersion)
					? rv
					: undefined;
			if (liveVerdict && (liveVerdict.status === "changes_required" || liveVerdict.status === "gaps_found")) {
				const prefix =
					liveVerdict.status === "changes_required"
						? `changes required by ${liveVerdict.reviewer!.trim()}`
						: `gaps found by ${liveVerdict.reviewer!.trim()}`;
				const stripped = typeof liveVerdict.summary === "string"
					? liveVerdict.summary.replace(VERDICT_PREFIX_RE, "").trim()
					: "";
				const detail = cleanDiskReadyLine(stripped, 48);
				const cols = [
					taskId,
					target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					detail ? `${prefix}: ${detail}` : prefix,
				];
				blocked.push({ line: `  ${cols.join("  ")}`, priority: 2, createdAt });
				continue;
			}

			let modeTag: string;
			if (
				rec.deliverableDiffStat &&
				typeof rec.deliverableDiffStat.files === "number" &&
				typeof rec.deliverableDiffStat.added === "number" &&
				typeof rec.deliverableDiffStat.deleted === "number"
			) {
				const { files, added, deleted, binary } = rec.deliverableDiffStat;
				const binCount = typeof binary === "number" && binary > 0 ? Math.floor(binary) : 0;
				if (files === 0 && added === 0 && deleted === 0 && !binCount) modeTag = "wt:clean";
				else if (added === 0 && deleted === 0 && binCount) modeTag = `wt:${binCount}bin`;
				else modeTag = `wt:+${added}/-${deleted}${binCount ? `(${binCount}bin)` : ""}`;
			} else if (rec.worktreeBranch) {
				modeTag = "[wt]";
			} else if (memberInfo?.role === "reviewer") {
				modeTag = "[review]";
			} else {
				modeTag = "[no-wt]";
			}
			const verdictTag =
				liveVerdict?.status === "accepted"
					? `Review passed (${liveVerdict.reviewer!.trim()})`
					: liveVerdict?.status === "reviewed"
						? `Reviewed (${liveVerdict.reviewer!.trim()})`
						: undefined;
			const evidence =
				cleanDiskReadyLine(rec.deliverableVerifySummary, 52) ??
				compactDiskReadySnippet(rec.lastReportText, 52);
			const cols = [
				taskId,
				target,
				...(label ? [label] : []),
				...(versionTag ? [versionTag] : []),
				modeTag,
				...(verdictTag ? [verdictTag] : []),
				...(evidence ? [evidence] : []),
			];
			accept.push({ line: `  ${cols.join("  ")}`, createdAt });
		}
	}

	if (blocked.length === 0 && accept.length === 0 && reviewing.length === 0 && waitingDeps.length === 0) {
		return "[READY]\n(no tasks awaiting acceptance or blocked)";
	}
	blocked.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
	accept.sort((a, b) => a.createdAt - b.createdAt);
	reviewing.sort((a, b) => a.createdAt - b.createdAt);
	waitingDeps.sort((a, b) => a.createdAt - b.createdAt);
	const lines: string[] = [];
	if (blocked.length > 0 || accept.length > 0 || reviewing.length > 0) {
		lines.push("[READY]");
		if (blocked.length > 0) {
			lines.push(`BLOCKED (${blocked.length})`);
			for (const row of blocked) lines.push(row.line);
		}
		if (accept.length > 0) {
			lines.push(`ACCEPT (${accept.length})`);
			for (const row of accept) lines.push(row.line);
		}
		if (reviewing.length > 0) {
			lines.push(`REVIEWING (${reviewing.length})`);
			for (const row of reviewing) lines.push(row.line);
		}
	}
	if (waitingDeps.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push("[WAITING DEPENDENCY]");
		for (const row of waitingDeps) lines.push(row.line);
	}
	return lines.join("\n");
}

function readDiskTeamMemberMeta(stewardRoot: string): {
	members: Record<string, { role?: string; sessionFile?: string; generation?: number }>;
	memberDirOf: (name: string) => string | undefined;
} {
	const diskTeam = readDiskTeamJson(stewardRoot);
	return { members: diskTeam.members ?? {}, memberDirOf: createDiskMemberDirResolver(stewardRoot, diskTeam) };
}

function formatDiskMergeReadyFinishItems(
	rows: readonly { taskId: string; workflowId?: string; hasWorktree: boolean }[],
): string {
	const workflows = new Map<string, boolean>();
	for (const row of rows) {
		const wfId = row.workflowId?.trim() || row.taskId;
		workflows.set(wfId, (workflows.get(wfId) ?? false) || row.hasWorktree);
	}
	const entries = [...workflows.entries()].slice(0, 5);
	const sample = entries
		.map(([wfId, hasWorktree]) => (hasWorktree ? `{ wfId: "${wfId}", merge: true }` : `{ wfId: "${wfId}" }`))
		.join(", ");
	return `${sample}${workflows.size > 5 ? ", ..." : ""}`;
}

function formatDiskDecisionsQueue(stewardRoot: string, delegated: readonly DiskTaskRecord[]): string {
	const { members, memberDirOf } = readDiskTeamMemberMeta(stewardRoot);
	const mergeReady: Array<{ taskId: string; workflowId?: string; hasWorktree: boolean; line: string; createdAt: number }> = [];
	const rework: Array<{ line: string; createdAt: number }> = [];
	const needsDecision: Array<{ line: string; priority: number; createdAt: number }> = [];
	let activeCount = 0;
	let reviewingCount = 0;
	let waitingDepCount = 0;

	const activeReviewSubjects = new Set<string>();
	for (const rec of delegated) {
		if (
			(rec.state === "active" || rec.state === "queued") &&
			rec.reportedDone !== true &&
			typeof rec.reviewOf === "string" &&
			rec.reviewOf.trim()
		) {
			activeReviewSubjects.add(rec.reviewOf.trim());
		}
	}

	const workflows = readDiskWorkflows(stewardRoot);
	for (const rec of delegated) {
		const taskId = typeof rec.taskId === "string" ? rec.taskId : "";
		if (!taskId) continue;
		const target = typeof rec.target === "string" ? rec.target : "?";
		const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const cls = classifyWorkflowStepRow(rec, wfId ? workflows[wfId] : undefined);
		if (cls.suppressedFromQueues) continue;
		const label = cleanDiskReadyLine(deriveTaskTitle(rec.title, String(rec.text ?? "")), 28);
		const isLinkedReview = typeof rec.reviewOf === "string" && rec.reviewOf.trim() !== "";
		// Mirrors foreground `isAutoClosingDelivered`: a delivered linked review, workflow step, or explorer hides until
		// auto-close settles, unless its turn failed (then it must surface as a decision).
		if (
			(isLinkedReview || Boolean(wfId) || members[target]?.role === "explorer") &&
			rec.state === "pending_review" &&
			rec.reportedDone === true &&
			!cls.isFailedPending
		) {
			continue;
		}

		if (rec.waitingDependency === true) {
			const depBlock = normalizeDependencyBlockLenient(rec.dependencyBlock);
			if (depBlock) {
				const reason = cleanDiskReadyLine(depBlock.reason, 56) ?? "dependency blocked";
				needsDecision.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), `dependency: ${reason}`].join("  ")}`,
					priority: 2,
					createdAt,
				});
			} else {
				waitingDepCount += 1;
			}
			continue;
		}
		// Linked review tasks in progress count under `reviewing` rather than actionable merge items; other linked
		// review states (failed pending_review) fall through to the same decision handling as ordinary tasks.
		if (isLinkedReview && (rec.state === "active" || rec.state === "queued")) {
			reviewingCount += 1;
			continue;
		}

		const conflict = resolveDiskTaskWorktreeConflict(stewardRoot, taskId, memberDirOf(target));
		if (conflict) {
			needsDecision.push({
				line: `  ${[taskId, target, ...(label ? [label] : []), `git conflict (${conflict})`].join("  ")}`,
				priority: 0,
				createdAt,
			});
			continue;
		}

		const liveVerdict =
			rec.reviewVerdict &&
			typeof rec.reviewVerdict.status === "string" &&
			(rec.reviewVerdict.forVersion === undefined ||
				rec.deliverableVersion === undefined ||
				rec.reviewVerdict.forVersion === rec.deliverableVersion)
				? rec.reviewVerdict
				: undefined;

		if ((rec.state === "active" || rec.state === "queued") && typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()) {
			const note = cleanDiskReadyLine(rec.lastBlockerText, 56) ?? "blocked";
			needsDecision.push({
				line: `  ${[taskId, target, ...(label ? [label] : []), `blocker: ${note}`].join("  ")}`,
				priority: 1,
				createdAt,
			});
			continue;
		}

		if (rec.state === "pending_review") {
			if (cls.isFailedPending) {
				const reason = compactDiskReadySnippet(rec.lastReportText, 56) ?? "turn failed";
				needsDecision.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), reason].join("  ")}`,
					priority: 1,
					createdAt,
				});
				continue;
			}
			if (activeReviewSubjects.has(taskId)) {
				continue;
			}
			if (liveVerdict?.status === "changes_required" || liveVerdict?.status === "gaps_found") {
				const summary = cleanDiskReadyLine(liveVerdict.summary, 52);
				const reason = `${liveVerdict.status}${summary ? `: ${summary}` : ""}`;
				rework.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), reason].join("  ")}`,
					createdAt,
				});
				continue;
			}

			const badges: string[] = [];
			if (liveVerdict?.status === "accepted" || liveVerdict?.status === "reviewed") {
				badges.push("✓ review");
			}
			const hasWorktree = Boolean(rec.worktreeBranch);
			if (badges.length === 0) badges.push(hasWorktree ? "[wt]" : "[no-wt]");
			else if (hasWorktree) badges.push("[wt]");
			mergeReady.push({
				taskId,
				...(typeof rec.workflowId === "string" && rec.workflowId.trim() ? { workflowId: rec.workflowId.trim() } : {}),
				hasWorktree,
				line: `  ${[taskId, target, ...(label ? [label] : []), badges.join(" ")].join("  ")}`,
				createdAt,
			});
			continue;
		}
		if (rec.state === "active" || rec.state === "queued") activeCount += 1;
	}

	const inProgTotal = activeCount + reviewingCount + waitingDepCount;
	const ipParts: string[] = [];
	if (activeCount > 0) ipParts.push(`${activeCount} active`);
	if (reviewingCount > 0) ipParts.push(`${reviewingCount} reviewing`);
	if (waitingDepCount > 0) ipParts.push(`${waitingDepCount} waiting-dep`);

	if (mergeReady.length === 0 && rework.length === 0 && needsDecision.length === 0) {
		return inProgTotal > 0
			? `[DECISIONS]\n(no pending decisions)\nIN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`
			: "[DECISIONS]\n(no pending decisions or in-progress tasks)";
	}
	mergeReady.sort((a, b) => a.createdAt - b.createdAt);
	rework.sort((a, b) => a.createdAt - b.createdAt);
	needsDecision.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

	const lines: string[] = ["[DECISIONS]"];
	if (mergeReady.length > 0) {
		lines.push(`MERGE READY (${mergeReady.length})`);
		for (const row of mergeReady) lines.push(row.line);
		if (mergeReady.length >= 2) {
			lines.push(`  -> finish_wf({ items: [${formatDiskMergeReadyFinishItems(mergeReady)}] })`);
		}
	}
	if (rework.length > 0) {
		lines.push(`REWORK (${rework.length})`);
		for (const row of rework) lines.push(row.line);
	}
	if (needsDecision.length > 0) {
		lines.push(`NEEDS DECISION (${needsDecision.length})`);
		for (const row of needsDecision) lines.push(row.line);
	}
	if (inProgTotal > 0) {
		lines.push(`IN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`);
	}
	return lines.join("\n");
}

function sessionContextWindowOf(
	sessionPath: string,
	resolveContextWindow: (provider: string, modelId: string) => number | undefined,
): number | undefined {
	// Non-blocking read: a FIFO/special placeholder at the session path counts as no telemetry.
	const raw = readRegularFileSync(sessionPath);
	if (raw === undefined) return undefined;
	let latest: { provider: string; modelId: string } | undefined;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.includes('"model_change"')) continue;
		try {
			const rec = JSON.parse(line) as { type?: unknown; provider?: unknown; modelId?: unknown };
			if (rec.type === "model_change" && typeof rec.provider === "string" && typeof rec.modelId === "string") {
				latest = { provider: rec.provider, modelId: rec.modelId };
			}
		} catch {
			// Skip half-written or corrupt JSONL lines.
		}
	}
	if (!latest) return undefined;
	const window = resolveContextWindow(latest.provider, latest.modelId);
	return typeof window === "number" && Number.isFinite(window) && window > 0 ? Math.floor(window) : undefined;
}

function formatDiskMemberProfiles(
	stewardRoot: string,
	memberName: string,
	role: string,
	filter?: { member?: string; module?: string },
	resolveContextWindow?: (provider: string, modelId: string) => number | undefined,
): string {
	const store = readMemberProfilesFromRoot(stewardRoot);
	interface DiskTeamMember {
		name?: string;
		codename?: string;
		role?: string;
		department?: string;
		generation?: number;
		temporary?: boolean;
		sessionFile?: string;
	}
	const diskTeam = readDiskTeamJson(stewardRoot);
	const members: Record<string, DiskTeamMember> = diskTeam.members ?? {};
	const memberDirOf = createDiskMemberDirResolver(stewardRoot, diskTeam);
	// `loadTeam` already trimmed department names/parents and aligned the manager seats.
	const depts = (diskTeam.departments ?? []).map((d) => ({
		name: (d.name ?? "").trim(),
		manager: typeof d.manager === "string" ? d.manager.trim() : "",
		parent: typeof d.parent === "string" ? d.parent.trim() : "",
	}));

	const liveStatusOf = (name: string): string => {
		const memberDir = memberDirOf(name);
		const file = memberDir ? diskMemberPathInside(stewardRoot, join(memberDir, "status.json")) : undefined;
		if (file) {
			// Non-blocking read: a FIFO/special placeholder at status.json counts as idle.
			const statusText = readRegularFileSync(file);
			if (statusText !== undefined) {
				try {
					const parsed = JSON.parse(statusText) as { state?: unknown };
					if (parsed.state === "running") return "busy";
					if (parsed.state === "waiting" || parsed.state === "stuck" || parsed.state === "dead") return parsed.state;
				} catch {
					// ignore corrupt status file
				}
			}
		}
		return "idle";
	};

	const deptMap = new Map(depts.map((d) => [d.name, d]));
	const isDescendant = (candidate: string | undefined, ancestor: string): boolean => {
		const start = candidate?.trim();
		if (!start) return false;
		const seen = new Set<string>([start]);
		let cursor = deptMap.get(start)?.parent;
		while (cursor && !seen.has(cursor)) {
			if (cursor === ancestor) return true;
			seen.add(cursor);
			cursor = deptMap.get(cursor)?.parent;
		}
		return false;
	};

	const toSubject = (name: string, m: DiskTeamMember): ProfileSubject => {
		const mRole = m.role || "worker";
		const mDept = (m.department ?? "").trim();
		const mGeneration = typeof m.generation === "number" && m.generation >= 1 ? Math.floor(m.generation) : 1;
		let deptModules: ProfileSubject["deptModules"];
		if (mRole === "manager" && mDept) {
			const subtree = Object.entries(members)
				.filter(([, other]) => {
					const od = (other.department ?? "").trim();
					return od === mDept || (Boolean(od) && isDescendant(od, mDept));
				})
				.map(([otherName, other]) => ({
					name: otherName,
					generation: typeof other.generation === "number" && other.generation >= 1 ? Math.floor(other.generation) : 1,
				}));
			const agg = aggregateDepartmentModules(store, subtree);
			if (Object.keys(agg).length > 0) deptModules = agg;
		}
		let sessionContext: ProfileSubject["sessionContext"];
		// `loadTeam` already normalized the recorded session path (a recorded in-`members/` file such as
		// `members/<dir>/alt.jsonl` is preserved; legacy flat/contested/retired recordings resolve to canonical).
		const sessionRel = typeof m.sessionFile === "string" && m.sessionFile.trim() ? m.sessionFile.trim() : undefined;
		const sessionPath = sessionRel ? resolve(stewardRoot, sessionRel) : undefined;
		if (sessionPath) {
			try {
				const contextWindow = resolveContextWindow ? sessionContextWindowOf(sessionPath, resolveContextWindow) : undefined;
				sessionContext = inspectMemberSessionContext(sessionPath, contextWindow !== undefined ? { contextWindow } : undefined);
			} catch {
				sessionContext = undefined;
			}
		}
		return {
			name,
			codename: m.codename?.trim() || name,
			role: mRole,
			...(mDept ? { department: mDept } : {}),
			generation: mGeneration,
			...(m.temporary === true ? { temporary: true } : {}),
			liveStatus: liveStatusOf(name),
			...(sessionContext ? { sessionContext } : {}),
			...(deptModules ? { deptModules } : {}),
		};
	};

	const memberQuery = filter?.member?.trim();
	const findByNameOrCodename = (q: string): [string, DiskTeamMember] | undefined => {
		if (members[q]) return [q, members[q]!];
		const lower = q.toLowerCase();
		for (const [k, m] of Object.entries(members)) {
			if (k.toLowerCase() === lower || (m.codename && m.codename.trim().toLowerCase() === lower)) {
				return [k, m];
			}
		}
		return undefined;
	};

	if (role !== "manager") {
		const selfRec = members[memberName] ?? { name: memberName, codename: memberName, role };
		if (memberQuery) {
			const matched = findByNameOrCodename(memberQuery);
			if (!matched || matched[0] !== memberName) {
				return `${PROFILE_DIRECT_CHAIN_PREFIX}only managers and boss can inspect other members' profiles.`;
			}
		}
		return formatMemberProfilesView([toSubject(memberName, selfRec)], store, {
			moduleFilter: filter?.module,
			detailed: Boolean(memberQuery),
			lang: "en",
		});
	}

	if (!members[memberName]) {
		// team.json is missing or unreadable (or no longer lists this manager): fall back to self-only view.
		const selfRec: DiskTeamMember = { name: memberName, codename: memberName, role };
		if (memberQuery && memberQuery.toLowerCase() !== memberName.toLowerCase()) {
			return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
		}
		return formatMemberProfilesView([toSubject(memberName, selfRec)], store, {
			moduleFilter: filter?.module,
			detailed: Boolean(memberQuery),
			lang: "en",
		});
	}

	const myDept = (members[memberName]?.department ?? "").trim();
	const actingVacant = actingVacantDeptsOf(stewardRoot, memberName, role);
	const directSubManagers = new Set<string>();
	for (const d of depts) {
		if ((d.parent ?? "") !== myDept || !d.manager) continue;
		const lead = members[d.manager];
		if (lead && lead.role === "manager" && (lead.department ?? "").trim() === d.name) {
			directSubManagers.add(d.manager);
		}
	}

	const visibleEntries: Array<[string, DiskTeamMember]> = [];
	const visibleNames = new Set<string>();
	for (const [otherName, m] of Object.entries(members)) {
		if (otherName === memberName) continue;
		const otherDept = (m.department ?? "").trim();
		const isDirectReport = Boolean(myDept) && otherDept === myDept;
		const isDirectSubMgr = directSubManagers.has(otherName);
		const isActingDown = Boolean(otherDept) && actingVacant.has(otherDept);
		if (isDirectReport || isDirectSubMgr || isActingDown) {
			visibleNames.add(otherName);
			visibleEntries.push([otherName, m]);
		}
	}

	if (memberQuery) {
		const matched = findByNameOrCodename(memberQuery);
		if (!matched) {
			return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
		}
		const [targetName, targetRec] = matched;
		if (targetName !== memberName && !visibleNames.has(targetName)) {
			return `${PROFILE_DIRECT_CHAIN_PREFIX}${targetRec.codename ?? targetName}(${targetName}) is outside your direct reporting scope.`;
		}
		return formatMemberProfilesView([toSubject(targetName, targetRec)], store, {
			moduleFilter: filter?.module,
			detailed: true,
			lang: "en",
		});
	}

	const roleRank = (r?: string) => (r === "manager" ? 0 : r === "worker" ? 1 : r === "reviewer" ? 2 : 3);
	visibleEntries.sort(
		([aName, a], [bName, b]) =>
			roleRank(a.role) - roleRank(b.role) ||
			(a.department ?? "").trim().localeCompare((b.department ?? "").trim()) ||
			aName.localeCompare(bName),
	);
	return formatMemberProfilesView(
		visibleEntries.map(([name, m]) => toSubject(name, m)),
		store,
		{ moduleFilter: filter?.module, detailed: false, lang: "en" },
	);
}

interface DiskTeamJson {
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

/** Non-blocking disk scan of `<stewardRoot>/worktree-index/*.json` counting non-scratch/snapshot/department worktrees owned by `memberSet`. */
function countDiskBlockingPoolWorktrees(stewardRoot: string, memberSet: ReadonlySet<string>): number {
	if (memberSet.size === 0) return 0;
	const dir = join(stewardRoot, WORKTREE_INDEX_DIR_NAME);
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

function readDiskMemberLiveStatus(
	stewardRoot: string,
	memberDir: string | undefined,
): { state?: string; taskId?: string; lastEventAt?: number; activityPhase?: string } | undefined {
	if (!memberDir) return undefined;
	const file = diskMemberPathInside(stewardRoot, join(memberDir, "status.json"));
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

function serializeDiskTaskForJson(rec: DiskTaskRecord, projectRoot?: string): GetWfJsonTask {
	const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
	const deliverablePath = projectRelativePath(rec.deliverablePath, projectRoot);
	const rawTitle =
		typeof rec.title === "string" && rec.title.trim()
			? rec.title.trim()
			: typeof rec.text === "string"
				? deriveTaskTitle(undefined, rec.text)
				: undefined;
	const title = rawTitle ? clipText(redactCommandSecrets(rawTitle), 80, "…") : undefined;
	const blocker =
		typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()
			? clipText(redactCommandSecrets(rec.lastBlockerText.trim()), 160, "…")
			: undefined;
	const wfId = typeof rec.workflowId === "string" && rec.workflowId.trim() ? rec.workflowId.trim() : undefined;
	const wfNodeId = typeof rec.workflowNodeId === "string" && rec.workflowNodeId.trim() ? rec.workflowNodeId.trim() : undefined;
	const pool = typeof rec.pool === "string" && rec.pool.trim() ? rec.pool.trim() : undefined;
	return {
		taskId,
		...(wfId ? { workflowId: wfId } : {}),
		...(wfNodeId ? { workflowNodeId: wfNodeId } : {}),
		target: typeof rec.target === "string" ? rec.target : "",
		assigner: typeof rec.assigner === "string" ? rec.assigner : "",
		state: typeof rec.state === "string" ? rec.state : "active",
		...(title ? { title } : {}),
		...(pool ? { pool } : {}),
		...(rec.waitingPool === true ? { waitingPool: true } : {}),
		...(rec.waitingDependency === true ? { waitingDependency: true } : {}),
		...(rec.readOnly === true ? { readOnly: true } : {}),
		...(rec.reportedDone === true ? { reportedDone: true } : {}),
		...(typeof rec.deliverableVersion === "number" ? { deliverableVersion: rec.deliverableVersion } : {}),
		...(deliverablePath ? { deliverablePath } : {}),
		...(typeof rec.reworkCount === "number" && rec.reworkCount > 0 ? { reworkCount: rec.reworkCount } : {}),
		createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
		...(blocker ? { lastBlockerText: blocker } : {}),
	};
}

const diskWfChangesTracker = new WfChangesTracker();
let diskWfChangesEpochSeq = 0;
let diskWfChangesGlobalEpoch = 0;
const diskWfChangesMemberEpoch = new Map<string, number>();
const diskWfChangesKeyEpoch = new Map<string, number>();

function diskWfChangesKey(stewardRoot: string, memberName: string): string {
	return `${stewardRoot}\0${memberName}`;
}

function writeDiskWfChangesBaseline(key: string, snapshot: WfChangeSnapshot): void {
	diskWfChangesTracker.set(key, snapshot);
	diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
}

/** Monotonic epoch for `(stewardRoot, memberName)` bumped on every baseline set or reset (prevents stale async worker write-back). */
export function getDiskMemberWfChangesEpoch(stewardRoot: string, memberName: string): number {
	const key = diskWfChangesKey(stewardRoot, memberName);
	return Math.max(
		diskWfChangesGlobalEpoch,
		diskWfChangesMemberEpoch.get(memberName) ?? 0,
		diskWfChangesKeyEpoch.get(key) ?? 0,
	);
}

/** Read the cached `get_wf({ section: "changes" })` baseline for a member in the current thread. */
export function getDiskMemberWfChangesBaseline(stewardRoot: string, memberName: string): WfChangeSnapshot | undefined {
	return diskWfChangesTracker.get(diskWfChangesKey(stewardRoot, memberName));
}

/** Synchronize a `get_wf({ section: "changes" })` baseline computed off-thread back into the main thread tracker. */
export function setDiskMemberWfChangesBaseline(
	stewardRoot: string,
	memberName: string,
	snapshot: WfChangeSnapshot | undefined,
): void {
	const key = diskWfChangesKey(stewardRoot, memberName);
	if (snapshot) writeDiskWfChangesBaseline(key, snapshot);
	else {
		diskWfChangesTracker.reset(key);
		diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
	}
}

/** Reset cached `get_wf({ section: "changes" })` baseline(s) in the Rack process (compaction, session switch, or tests). */
export function resetDiskMemberWfChangesBaseline(stewardRoot?: string, memberName?: string): void {
	if (stewardRoot !== undefined && memberName !== undefined) {
		const key = diskWfChangesKey(stewardRoot, memberName);
		diskWfChangesTracker.reset(key);
		diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
		return;
	}
	if (memberName !== undefined) {
		const suffix = `\0${memberName}`;
		for (const key of diskWfChangesTracker.keys()) {
			if (key.endsWith(suffix)) diskWfChangesTracker.reset(key);
		}
		diskWfChangesMemberEpoch.set(memberName, ++diskWfChangesEpochSeq);
		return;
	}
	diskWfChangesTracker.reset();
	diskWfChangesGlobalEpoch = ++diskWfChangesEpochSeq;
}

function buildDiskArchivedWorkflowStatusMap(
	stewardRoot: string,
	removedIds: readonly string[],
): Map<string, "completed" | "cancelled"> | undefined {
	if (removedIds.length === 0) return undefined;
	const wanted = new Set(removedIds);
	const out = new Map<string, "completed" | "cancelled">();
	const hist = readDiskWorkflowHistoryMap(stewardRoot);
	for (const id of wanted) {
		const rec = hist.get(id);
		if (rec) out.set(id, rec.status);
	}
	return out;
}

function attachDiskIntegrationPreview(
	stewardRoot: string,
	projectRoot: string | undefined,
	ownerDept: string,
	candidates: readonly WfIntegrationCandidate[],
	serialized?: GetWfJsonWorkflow[],
	options?: { emitWhenAllSkipped?: boolean; omitIndividual?: boolean },
): { json: GetWfJsonIntegrationPreview; text: string } | undefined {
	if (!projectRoot) return undefined;
	const entriesByWtId = new Map<
		string,
		{ taskId: string; path: string; branch: string; base: string; root: string; parentPath?: string }
	>();
	const { includedWfIds, includedWorktreeIds, wfIdByWorktreeId, skipped } = partitionIntegrationCandidates(
		candidates,
		(wf) => {
			const wtId = wf.worktreeId ?? wf.id;
			const entry = readDiskWorktreeIndexEntry(stewardRoot, wtId);
			if (!entry) return wf.worktreeId ? { kind: "worktree_missing" } : { kind: "no_worktree" };
			if (entry.kind === "department") return { kind: "department_worktree" };
			if (!entry.path || !entry.branch || !existsSync(entry.path)) return { kind: "worktree_missing" };
			const recId = entry.taskId ?? wtId;
			entriesByWtId.set(recId, {
				taskId: recId,
				path: entry.path,
				branch: entry.branch,
				base: entry.base ?? "",
				root: entry.root ?? projectRoot,
				...(entry.parentPath ? { parentPath: entry.parentPath } : {}),
			});
			return { kind: "integrable", worktreeId: recId };
		},
	);
	const deptWtInfo = ownerDept ? findDiskDeptWorktreeInfo(stewardRoot, ownerDept) : undefined;
	const hasDeptWt = Boolean(deptWtInfo && existsSync(deptWtInfo.path));
	if (includedWorktreeIds.length === 0) {
		if (options?.emitWhenAllSkipped && skipped.length > 0) {
			return buildNoIntegrableWorktreesAttachment(skipped, {
				mode: hasDeptWt ? "no-ff" : "squash",
				...(hasDeptWt && deptWtInfo?.branch ? { baseBranch: deptWtInfo.branch } : {}),
			});
		}
		return undefined;
	}
	const items = includedWorktreeIds.map((recId) => {
		const e = entriesByWtId.get(recId)!;
		return {
			id: recId,
			record: {
				taskId: e.taskId,
				path: e.path,
				branch: e.branch,
				base: e.base,
				root: e.root,
				...(e.parentPath ? { parentPath: e.parentPath } : {}),
				createdAt: 0,
			},
		};
	});
	// Same target/strategy resolution as the Host side and the real merge (parentPath → nested no-ff, else root squash).
	const plan = resolveIntegrationPreviewPlan({ items, fallbackTargetDir: projectRoot });
	const preview = plan.ok
		? previewWorktreeIntegration({
				targetDir: plan.targetDir,
				items,
				...(plan.strategy ? { strategy: plan.strategy } : {}),
			})
		: unknownIntegrationPreview({ sequence: includedWorktreeIds, error: plan.error });
	const omitIndividual = Boolean(options?.omitIndividual && serialized && serialized.length > 0);
	const json = serializeIntegrationPreviewForJson(preview, {
		included: includedWfIds,
		skipped,
		omitIndividual,
	});
	if (serialized && serialized.length > 0) {
		const byWfId = new Map(serialized.map((w) => [w.id, w] as const));
		for (const item of preview.individual) {
			const wfId = wfIdByWorktreeId.get(item.id) ?? item.id;
			const target = byWfId.get(wfId);
			if (target) {
				target.integration = {
					status: item.status,
					overlappingFiles: [...item.overlappingFiles],
					conflictingFiles: [...item.conflictingFiles],
					...(item.dirty !== undefined ? { dirty: item.dirty } : {}),
					...(item.error ? { error: redactCommandSecrets(item.error) } : {}),
				};
			}
		}
	}
	const coverageNote = formatIntegrationCoverageNote(includedWfIds, skipped);
	return { json, text: coverageNote ? `${preview.text}\n${coverageNote}` : preview.text };
}

function buildDiskOverviewJsonSnapshot(input: {
	stewardRoot: string;
	diskTeam: DiskTeamJson;
	actorScope: ActorReadScope;
	memberName: string;
	role: string;
	section: string;
	allTasks: readonly DiskTaskRecord[];
	own: readonly DiskTaskRecord[];
	delegated: readonly DiskTaskRecord[];
	allWorkflows: readonly GraphWorkflowRecord[];
	ownedWorkflows: readonly GraphWorkflowRecord[];
	visibleWorkflows: readonly GraphWorkflowRecord[];
	now: number;
	includeSettlementDetails: boolean;
	includeDiff?: boolean;
	includeIntegration?: boolean;
	includeOutput?: boolean;
	includeDeliverableBodies?: boolean;
	detail?: GetWfDetailLevel;
	includeCapacity?: boolean;
}): GetWfJsonSnapshot {
	const {
		stewardRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now,
		includeSettlementDetails,
		includeDiff,
		includeIntegration,
		includeOutput,
		includeDeliverableBodies,
	} = input;
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const membersRoot = join(stewardRoot, "members");
	const rawMembers = diskTeam.members ?? {};
	const selfMeta = rawMembers[memberName];
	const myDept = actorScope.ownerDept;
	const isManager = actorScope.isManager;
	const scope = { actor: memberName, role, department: myDept };

	// Build Allocation map & pause lookup across disk tasks (matching Host `graph-query.ts`).
	const allocatedTaskByMember = new Map<string, string>();
	const openTaskIds = new Set<string>();
	for (const rec of allTasks) {
		const target = typeof rec.target === "string" ? rec.target.trim() : "";
		const tid = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const st = rec.state ?? "active";
		if (tid && rec.reportedDone !== true && st !== "pending_review") openTaskIds.add(tid);
		if (
			target &&
			target !== "boss" &&
			tid &&
			rec.waitingDependency !== true &&
			rec.waitingPool !== true &&
			rec.reportedDone !== true &&
			(st === "active" || st === "queued")
		) {
			if (!allocatedTaskByMember.has(target) || st === "active") {
				allocatedTaskByMember.set(target, tid);
			}
		}
	}
	const pauseState = parsePauseStateJson(readRegularFileSync(join(stewardRoot, PAUSE_STATE_FILE)), rawMembers);
	const memberDirOf = createDiskMemberDirResolver(stewardRoot, diskTeam);
	const liveStatusCache = new Map<string, ReturnType<typeof readDiskMemberLiveStatus>>();
	const liveStatusOfMember = (name: string): ReturnType<typeof readDiskMemberLiveStatus> => {
		if (!liveStatusCache.has(name)) {
			liveStatusCache.set(name, readDiskMemberLiveStatus(stewardRoot, memberDirOf(name)));
		}
		return liveStatusCache.get(name);
	};
	const isMemberPaused = (name: string): boolean => {
		const meta = rawMembers[name];
		if (!meta) return false;
		return isMemberPausedFromDisk(pauseState, name, meta.generation, liveStatusOfMember(name)?.state, openTaskIds);
	};

	const wfById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
	const filteredWfs =
		section === "ready" || section === "decisions"
			? ownedWorkflows.filter((wf) => wf.status === "awaiting_settlement" || wf.status === "blocked")
			: visibleWorkflows;
	const diskSettlementCtx = createDiskSettlementQueryContext();
	const workflows = filteredWfs.map((wf) => {
		const deptWtId =
			wf.status === "awaiting_settlement" || includeDiff
				? resolveDiskDepartmentWorktreeIdForWorkflow(stewardRoot, diskTeam, wf)
				: undefined;
		const settlementInput =
			(includeSettlementDetails && wf.status === "awaiting_settlement") || includeDiff
				? buildDiskSettlementWorkflowInput(stewardRoot, wf, diskTeam, allTasks, diskSettlementCtx)
				: undefined;
		return serializeLiveWorkflowForJson(wf, {
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			...(includeOutput ? { includeOutput: true } : {}),
			...(includeDeliverableBodies ? { includeDeliverableBodies: true } : {}),
			...(settlementInput
				? { settlementInput }
				: wf.status === "awaiting_settlement"
					? {
							settlementPrediction: buildDiskSettlementPrediction(
								stewardRoot,
								diskTeam,
								wf,
								diskSettlementCtx,
								projectRoot,
								deptWtId,
							),
						}
					: {}),
			...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
			detail,
		});
	});
	const integrationPreview = includeIntegration
		? attachDiskIntegrationPreview(
				stewardRoot,
				projectRoot,
				myDept,
				filteredWfs.map((wf) => ({ kind: "live", workflow: wf })),
				workflows,
				{ omitIndividual: detail !== "full" },
			)
		: undefined;

	const directChildDepts = isManager && myDept ? actorScope.directChildDepts : [];
	const isSubtreeOf = (deptName: string, root: string): boolean => isSameOrDescendantDepartmentLike(diskTeam, deptName, root);

	const pools: GetWfJsonPool[] =
		isManager && myDept
			? (diskTeam.pools ?? [])
					.filter((p) => (p.department ?? "").trim() === myDept && typeof p.name === "string" && p.name.trim())
					.map((p) => {
						const pName = p.name!.trim();
						const allPoolMembers = (p.members ?? []).filter((m) => Boolean(rawMembers[m]));
						const pMembers = allPoolMembers.filter((m) => !isMemberPaused(m));
						const active = pMembers.filter((m) => allocatedTaskByMember.has(m)).length;
						const queued = allTasks.filter((t) => t.waitingPool === true && t.pool === pName).length;
						const memberSet = new Set(allPoolMembers);
						const openMemberTasks = allTasks.filter(
							(t) => t.waitingPool !== true && typeof t.target === "string" && memberSet.has(t.target),
						).length;
						const unmergedWorktrees = p.temporary ? countDiskBlockingPoolWorktrees(stewardRoot, memberSet) : 0;
						const runningBgTasks = p.temporary ? countDiskRunningBgTasks(stewardRoot, memberSet) : 0;
						const tempDept = p.temporary
							? findTemporaryDepartmentAncestor(diskTeam.departments, myDept)
							: undefined;
						return buildPoolSnapshot({
							name: pName,
							role: p.role ?? "worker",
							department: myDept,
							temporary: p.temporary === true,
							autoReleasePending: p.autoReleasePending === true,
							allMembers: allPoolMembers,
							liveMembers: pMembers,
							active,
							queued,
							liveWorkflows: allWorkflows,
							openMemberTasks,
							unmergedWorktrees,
							runningBgTasks,
							...(tempDept ? { temporaryDepartment: tempDept } : {}),
							teamPaused: pauseState.teamPaused === true,
						});
					})
			: [];

	const wfHistory = directChildDepts.length > 0 ? readDiskWorkflowHistoryMap(stewardRoot) : new Map<string, GraphWorkflowHistoryRecord>();
	const wfLoad = computeOwnedWorkflowLoad(ownedWorkflows);
	const activeWfOwners = collectActiveWorkflowOwners(allWorkflows);
	const departments: GetWfJsonDepartment[] = directChildDepts
		.filter((d) => typeof d.name === "string" && d.name.trim())
		.map((d) => {
			const dName = d.name!.trim();
			const staff = Object.entries(rawMembers).filter(([mName, m]) => {
				if (m.role === "manager" || isMemberPaused(mName)) return false;
				return isSubtreeOf((m.department ?? "").trim(), dName);
			});
			const activeStaff = staff.filter(([mName]) => allocatedTaskByMember.has(mName)).length;
			const subPools = new Set(
				(diskTeam.pools ?? [])
					.filter((p) => typeof p.name === "string" && isSubtreeOf((p.department ?? "").trim(), dName))
					.map((p) => p.name!.trim()),
			);
			const queuedPoolTasks = allTasks.filter(
				(t) => t.waitingPool === true && typeof t.pool === "string" && subPools.has(t.pool),
			).length;
			const mgrName = d.manager?.trim() || undefined;
			const mgrMeta = mgrName ? rawMembers[mgrName] : undefined;
			const mgrPaused = Boolean(mgrName && isMemberPaused(mgrName));
			const mgrActive =
				mgrName && mgrMeta && !mgrPaused
					? allocatedTaskByMember.has(mgrName) || activeWfOwners.owners.has(mgrName) || activeWfOwners.departments.has(dName)
					: undefined;
			const rep = inspectDiskSubDeptDeliveryReport(stewardRoot, myDept, dName, wfHistory);
			const readyUnits = rep?.ok ? rep.readyUnits : [];
			return {
				name: dName,
				parent: myDept,
				...(mgrName ? { manager: mgrName } : {}),
				...(mgrMeta?.codename ? { managerCodename: mgrMeta.codename } : {}),
				...(mgrPaused ? { managerPaused: true } : {}),
				...(mgrActive !== undefined ? { managerActive: mgrActive } : {}),
				temporary: d.temporary === true,
				totalStaff: staff.length,
				activeStaff,
				availableStaff: Math.max(0, staff.length - activeStaff),
				queuedPoolTasks,
				readyOutputs: readyUnits.length,
				readyUnitIds: readyUnits.map((u) => u.unitId),
				...(rep?.ok && rep.dirtyWorkingTree ? { dirtyWorkingTree: true } : {}),
				...(rep?.ok && rep.unknownUnits?.length ? { unknownUnitIds: [...rep.unknownUnits] } : {}),
				...(rep?.ok && rep.dependencies.length
					? {
							dependencies: rep.dependencies.map((dep) => ({
								from: dep.from,
								to: dep.to,
								provenance: dep.provenance,
								reason: dep.reason,
							})),
						}
					: {}),
			};
		});
	const filteredDepartments =
		section === "ready" || section === "decisions"
			? departments.filter((d) => d.readyOutputs > 0 || d.dirtyWorkingTree === true)
			: departments;

	const visibleMemberEntries = isManager && myDept
		? Object.entries(rawMembers).filter(([mName, m]) => {
				if (mName === memberName) return false;
				const md = (m.department ?? "").trim();
				if (md === myDept) return true;
				const child = directChildDepts.find((d) => d.name === md);
				if (!child) return false;
				return m.role === "manager" || !child.manager?.trim();
			})
		: selfMeta
			? [[memberName, selfMeta] as const]
			: [];

	const directStaff = visibleMemberEntries.filter(([mName, m]) => m.role !== "manager" && !isMemberPaused(mName));
	const directBusy = directStaff.filter(([mName]) => allocatedTaskByMember.has(mName)).length;
	const deptTotal = departments.reduce((sum, d) => sum + d.totalStaff, 0);
	const deptBusy = departments.reduce((sum, d) => sum + d.activeStaff, 0);
	const poolQueued =
		pools.reduce((sum, p) => sum + p.queued, 0) +
		departments.reduce((sum, d) => sum + d.queuedPoolTasks, 0);
	const managersTotal = departments.filter((d) => d.managerActive !== undefined).length;
	const managersActive = departments.filter((d) => d.managerActive === true).length;
	const capacity = {
		workersBusy: directBusy + deptBusy,
		workersTotal: directStaff.length + deptTotal,
		bgRunning: readDiskRunningBgTaskIds(stewardRoot, memberName, selfMeta?.generation).size,
		poolQueued,
		ownedWorkflows: wfLoad.ownedWorkflows,
		awaitingDecision: wfLoad.awaitingDecision,
		reworkingWorkflows: wfLoad.reworkingWorkflows,
		ownedWorktrees: wfLoad.ownedWorktrees,
		managersActive,
		managersTotal,
	};

	const omitRoster = detail === "compact" || ((section === "ready" || section === "decisions") && detail !== "full");
	const members: GetWfJsonMember[] = omitRoster
		? []
		: [...visibleMemberEntries]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([mName, m]) => {
					const live = liveStatusOfMember(mName);
					const status = synthesizeMemberExecution({
						allocatedTaskId: allocatedTaskByMember.get(mName),
						trackerState: live?.state,
						trackerTaskId: live?.taskId,
						activityPhase: live?.activityPhase,
						lastEventAt: live?.lastEventAt,
						now,
						paused: isMemberPaused(mName),
					});
					return {
						name: mName,
						codename: m.codename?.trim() || mName,
						role: m.role ?? "worker",
						department: m.department ?? "",
						...(m.pool ? { pool: m.pool } : {}),
						temporary: m.temporary === true,
						...status,
					};
				});

	const scopedTasks = isManager ? [...own, ...delegated] : [...own];
	const seenTaskIds = new Set<string>();
	const tasks: GetWfJsonTask[] = [];
	for (const rec of scopedTasks) {
		const tid = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!tid || seenTaskIds.has(tid)) continue;
		seenTaskIds.add(tid);
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const st = rec.state ?? "active";
		if (wfId) {
			const cls = classifyWorkflowStepRow(rec, wfById.get(wfId));
			if (cls.suppressedFromQueues || cls.autoClosing) continue;
		}
		if ((section === "ready" || section === "decisions") && st !== "pending_review" && !rec.lastBlockerText) {
			continue;
		}
		tasks.push(serializeDiskTaskForJson(rec, projectRoot));
	}

	return {
		schemaVersion: 1,
		scope,
		section,
		generatedAt: now,
		workflows,
		...(omitRoster ? { capacity } : { pools, members, ...(input.includeCapacity ? { capacity } : {}) }),
		departments: filteredDepartments,
		tasks,
		...(integrationPreview ? { integration: integrationPreview.json } : {}),
	};
}

function formatDiskWfJsonSnapshot(input: {
	stewardRoot: string;
	diskTeam: DiskTeamJson;
	actorScope: ActorReadScope;
	memberName: string;
	role: string;
	taskId?: string;
	wfIds?: readonly string[];
	section: string;
	allTasks: readonly DiskTaskRecord[];
	own: readonly DiskTaskRecord[];
	delegated: readonly DiskTaskRecord[];
	allWorkflows: readonly GraphWorkflowRecord[];
	ownedWorkflows: readonly GraphWorkflowRecord[];
	visibleWorkflows: readonly GraphWorkflowRecord[];
	includeDeliverables?: boolean;
	includeDiff?: boolean;
	includeIntegration?: boolean;
	detail?: GetWfDetailLevel;
	maxChars?: number;
	liveRegistry?: LiveToolRegistrySnapshot;
	codemodeEnabled?: boolean;
}): string {
	const {
		stewardRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		taskId,
		wfIds,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		includeDeliverables,
		includeDiff,
		includeIntegration,
		maxChars,
		liveRegistry,
		codemodeEnabled,
	} = input;
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const now = Date.now();
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const membersRoot = join(stewardRoot, "members");
	const myDept = actorScope.ownerDept;
	const scope = { actor: memberName, role, department: myDept };

	// Ordered batch lookup (`wfIds` passed)
	if (wfIds && wfIds.length > 0) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const diskBatchCtx = createDiskSettlementQueryContext();
		return executeBatchWfJsonQuery({
			wfIds,
			scope,
			actorScope,
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			includeDeliverables: Boolean(includeDeliverables),
			includeDiff: Boolean(includeDiff),
			includeIntegration: Boolean(includeIntegration),
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: "Workflow not found:",
			findLive: (targetId) => liveById.get(targetId),
			findArchived: buildDiskArchivedLookup(stewardRoot),
			buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(stewardRoot, wf, diskTeam, allTasks, diskBatchCtx),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachDiskIntegrationPreview(stewardRoot, projectRoot, myDept, candidates, serialized, options),
		});
	}

	// Single-ID lookup (including `"wf-xxxx/<nodeId>"` node lookup)
	if (taskId) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const parsedTarget = parseWfNodeTarget(taskId);
		if (parsedTarget?.nodeId) {
			return executeSingleWfNodeJsonQuery({
				wfId: parsedTarget.wfId,
				nodeId: parsedTarget.nodeId,
				scope,
				actorScope,
				now,
				...(projectRoot ? { projectRoot } : {}),
				membersRoot,
				includeDeliverables: Boolean(includeDeliverables),
				detail,
				...(maxChars !== undefined ? { maxChars } : {}),
				notFoundPrefix: "Workflow not found:",
				findLive: (targetId) => liveById.get(targetId),
				findArchived: (targetId) => readDiskArchivedWorkflow(stewardRoot, targetId),
				buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(stewardRoot, wf, diskTeam, allTasks),
			});
		}
		const single = executeSingleWfJsonQuery({
			wfId: taskId,
			scope,
			actorScope,
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			includeDeliverables: Boolean(includeDeliverables),
			includeDiff: Boolean(includeDiff),
			includeIntegration: Boolean(includeIntegration),
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: "Workflow not found:",
			findLive: (targetId) => liveById.get(targetId),
			findArchived: (targetId) => readDiskArchivedWorkflow(stewardRoot, targetId),
			buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(stewardRoot, wf, diskTeam, allTasks),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachDiskIntegrationPreview(stewardRoot, projectRoot, myDept, candidates, serialized, options),
		});
		if (single.handled) return single.text;
		const found = own.find((r) => r.taskId === taskId) ?? delegated.find((r) => r.taskId === taskId);
		if (found) {
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				task: serializeDiskTaskForJson(found, projectRoot),
			};
			return applyJsonMaxCharsBudget(snapshot, maxChars);
		}
		return `${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`;
	}

	if (section === "capabilities") {
		const rawMembers = diskTeam.members ?? {};
		const dept = (rawMembers[memberName]?.department ?? "").trim();
		const pauseState = parsePauseStateJson(readRegularFileSync(join(stewardRoot, PAUSE_STATE_FILE)), rawMembers);
		const paused = pauseState.teamPaused;
		const readOnlyTask = own.some((r) => r.state === "active" && r.readOnly === true && r.waitingDependency !== true);
		const deliveredFrozen = own.find((r) => r.state === "pending_review" || (r.reportedDone === true && r.state !== "active" && r.state !== "queued"));
		// Department main-branch ids are hashed (`dept-u-<hash>`) for non-ASCII/uppercase names, so resolve the department's live worktree through the shared disk index query instead of assuming `dept-<name>`.
		const deptWtPath = role === "manager" && dept ? findDiskDeptWorktreePath(stewardRoot, dept) : undefined;
		const departmentWorktreeRequired = role === "manager" && Boolean(projectRoot && existsSync(join(projectRoot, ".git"))) && !deptWtPath;
		const capabilities: GetWfJsonCapabilities = buildCapabilitiesSnapshot({
			role: role ?? "worker",
			department: dept,
			codemode: codemodeEnabled ?? true,
			paused,
			departmentWorktreeRequired,
			readOnlyTask,
			...(deliveredFrozen ? { deliveredFrozenTaskId: deliveredFrozen.taskId } : {}),
			...(liveRegistry ? { liveRegistry } : {}),
		});
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "capabilities",
			generatedAt: now,
			capabilities,
		};
		return applyJsonMaxCharsBudget(snapshot, maxChars);
	}

	const key = diskWfChangesKey(stewardRoot, memberName);
	if (section === "changes") {
		return executeWfChangesJsonQuery({
			scope,
			now,
			...(maxChars !== undefined ? { maxChars } : {}),
			getPrev: () => diskWfChangesTracker.get(key),
			setCurr: (curr) => {
				writeDiskWfChangesBaseline(key, curr);
			},
			buildLightOverview: () =>
				buildDiskOverviewJsonSnapshot({
					stewardRoot,
					diskTeam,
					actorScope,
					memberName,
					role,
					section: "all",
					allTasks,
					own,
					delegated,
					allWorkflows,
					ownedWorkflows,
					visibleWorkflows,
					now,
					includeSettlementDetails: false,
				}),
			buildFullOverview: () =>
				buildDiskOverviewJsonSnapshot({
					stewardRoot,
					diskTeam,
					actorScope,
					memberName,
					role,
					section: "all",
					allTasks,
					own,
					delegated,
					allWorkflows,
					ownedWorkflows,
					visibleWorkflows,
					now,
					includeSettlementDetails: true,
					detail,
				}),
			lookupArchivedStatuses: (removedWfIds) => buildDiskArchivedWorkflowStatusMap(stewardRoot, removedWfIds),
		});
	}

	const snapshot = buildDiskOverviewJsonSnapshot({
		stewardRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now,
		includeSettlementDetails: true,
		includeDiff: Boolean(includeDiff),
		includeIntegration: Boolean(includeIntegration),
		includeOutput: Boolean(includeDeliverables) || section === "ready" || section === "decisions",
		includeDeliverableBodies: Boolean(includeDeliverables),
		detail,
	});
	if (section === "all") {
		const baselineSnap =
			detail === "compact"
				? buildDiskOverviewJsonSnapshot({
						stewardRoot,
						diskTeam,
						actorScope,
						memberName,
						role,
						section: "all",
						allTasks,
						own,
						delegated,
						allWorkflows,
						ownedWorkflows,
						visibleWorkflows,
						now,
						includeSettlementDetails: false,
					})
				: snapshot;
		writeDiskWfChangesBaseline(key, buildWfChangeSnapshot(baselineSnap));
	}
	return applyJsonMaxCharsBudget(snapshot, maxChars);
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

function loadDiskWorkflowHistoryMap(stewardRoot: string): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	const filePath = join(stewardRoot, WORKFLOW_HISTORY_REL);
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

function buildDiskArchivedLookup(
	stewardRoot: string,
): (wfId: string) => GraphWorkflowHistoryRecord | undefined {
	let byId: ReadonlyMap<string, GraphWorkflowHistoryRecord> | undefined;
	return (wfId: string) => {
		if (!byId) byId = loadDiskWorkflowHistoryMap(stewardRoot);
		return byId.get(wfId);
	};
}

function readDiskArchivedWorkflow(stewardRoot: string, wfId: string): GraphWorkflowHistoryRecord | undefined {
	return buildDiskArchivedLookup(stewardRoot)(wfId);
}

function formatDiskWfDefinitionSnapshot(input: {
	stewardRoot: string;
	actorScope: ActorReadScope;
	taskId?: string;
	allWorkflows: readonly GraphWorkflowRecord[];
}): string {
	const { stewardRoot, actorScope, taskId, allWorkflows } = input;
	const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
	return executeWfDefinitionQuery({
		wfId: taskId,
		actorScope,
		notFoundPrefix: "Workflow not found:",
		findLive: (targetId) => liveById.get(targetId),
		findArchived: (targetId) => readDiskArchivedWorkflow(stewardRoot, targetId),
	});
}

export function readMemberTasksFromDisk(
	stewardRoot: string,
	memberName: string,
	role: string,
	taskId?: string,
	generation?: number,
	section?: "all" | "changes" | "ready" | "decisions" | "profiles" | "capabilities",
	filter?: { member?: string; module?: string },
	resolveContextWindow?: (provider: string, modelId: string) => number | undefined,
	format?: "text" | "json" | "definition",
	include?: readonly GetWfIncludeItem[],
	wfIdsRaw?: readonly string[],
	liveRegistry?: LiveToolRegistrySnapshot,
	codemodeEnabled?: boolean,
	detailRaw?: GetWfDetailLevel,
	maxCharsRaw?: number,
): string {
	const wfIds = normalizeRequestedWfIds(wfIdsRaw);
	const invalidSelection = validateWfIdSelection(taskId?.trim() || undefined, wfIds);
	if (invalidSelection) return invalidSelection;
	const detail = normalizeGetWfDetail(detailRaw);
	const maxChars = normalizeGetWfMaxChars(maxCharsRaw);
	if (format === "definition") {
		const wfRead = readDiskWorkflowsDetailed(stewardRoot);
		if (!wfRead.ok) {
			return `${MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX} (${wfRead.reason}): ${wfRead.path}. The original file was left untouched; fix it and retry.`;
		}
		const diskTeam = readDiskTeamJson(stewardRoot);
		const actorScope = computeActorReadScope(diskTeam, memberName, role);
		const allWorkflows = Object.values(wfRead.workflows);
		return formatDiskWfDefinitionSnapshot({
			stewardRoot,
			actorScope,
			taskId,
			allWorkflows,
		});
	}
	if (!taskId?.trim() && !wfIds?.length && (section === "profiles" || filter?.member?.trim() || filter?.module?.trim())) {
		const profileText = formatDiskMemberProfiles(stewardRoot, memberName, role, filter, resolveContextWindow);
		if (format === "json") {
			if (profileText.startsWith(PROFILE_NOT_FOUND_PREFIX) || profileText.startsWith(PROFILE_DIRECT_CHAIN_PREFIX)) {
				return profileText;
			}
			const selfDept = (readDiskTeamJson(stewardRoot).members?.[memberName]?.department ?? "").trim();
			const redacted = redactCommandSecrets(profileText);
			const clipped = maxChars ? applyTextMaxCharsBudget(redacted, Math.max(200, maxChars - 180)) : redacted;
			return JSON.stringify({
				schemaVersion: 1,
				scope: { actor: memberName, role, department: selfDept },
				section: "profiles",
				generatedAt: Date.now(),
				profilesText: clipped,
				...(clipped.length < redacted.length ? { truncated: true, omitted: ["profilesText"] } : {}),
			});
		}
		return applyTextMaxCharsBudget(profileText, maxChars);
	}
	const read = readDiskTaskLedger(stewardRoot);
	if (!read.ok) {
		// Same judgment and same reason text as the foreground `TaskLedgerCorruptError`: bad JSON / unknown version / non-array tasks /
		// missing taskId·target / illegal state must never read as "no tasks", or members would treat a corrupt ledger as upstream not assigning work.
		return `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${read.reason}): ${read.path}. The original file was left untouched; fix it and retry.`;
	}
	const all = read.tasks;
	// Legacy-package diagnostics (unparseable structure / illegal rows) come with the receipt: **valid tasks are still listed, diagnostics are appended at the end**;
	// they never replace or hide valid tasks — same policy as the foreground's single `onLegacyFault` warning.
	const withDiagnostics = (text: string): string => {
		const combined = read.diagnostics.length > 0 ? `${text}\n\n[LEDGER DIAGNOSTICS]\n${read.diagnostics.join("\n")}` : text;
		return applyTextMaxCharsBudget(combined, maxChars);
	};
	const byId = new Map<string, DiskTaskRecord>();
	for (const r of all) {
		if (typeof r.taskId === "string" && r.taskId) byId.set(r.taskId, r);
	}
	const diskTeam = readDiskTeamJson(stewardRoot);
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const actorScope = computeActorReadScope(diskTeam, memberName, role);
	const actingVacantDepts = actorScope.actingVacantDepts;
	// Generation isolation: the predecessor's unclosed rows must not be presented as "your tasks" to a rehired generation (they stay visible
	// in the shared ledger and to the superior, who can still accept the earlier deliverable by task id).
	// Tasks still waiting on upstream dependencies (`waitingDependency === true`) are also hidden from the target until activated.
	const own = all.filter(
		(r) =>
			r.target === memberName &&
			r.waitingDependency !== true &&
			(generation === undefined || r.generation === undefined || r.generation === generation),
	);
	const delegated =
		role === "manager" ? all.filter((r) => isDelegatedDiskTask(r, memberName, actingVacantDepts)) : [];
	const directParentIds = new Set(
		own
			.map((r) => (typeof r.parentTaskId === "string" ? r.parentTaskId.trim() : ""))
			.filter(Boolean),
	);
	const wfRead = readDiskWorkflowsDetailed(stewardRoot);
	if (!wfRead.ok) {
		return `${MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX} (${wfRead.reason}): ${wfRead.path}. The original file was left untouched; fix it and retry.`;
	}
	const allWorkflows = Object.values(wfRead.workflows);
	const ownedWorkflows = allWorkflows.filter((wf) => actorScope.canOwnWorkflow(wf));
	const visibleWorkflows = allWorkflows.filter((wf) => actorScope.canViewWorkflow(wf));

	const includeDeliverables = Boolean(include?.includes("deliverables"));
	const includeDiff = Boolean(include?.includes("diff"));
	const includeIntegration = Boolean(include?.includes("integration"));
	if (format === "json") {
		return formatDiskWfJsonSnapshot({
			stewardRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			taskId,
			...(wfIds ? { wfIds } : {}),
			section: section ?? "all",
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			includeDeliverables,
			includeDiff,
			includeIntegration,
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			...(liveRegistry ? { liveRegistry } : {}),
			...(codemodeEnabled !== undefined ? { codemodeEnabled } : {}),
		});
	}

	if (wfIds) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		return withDiagnostics(
			executeBatchWfTextQuery({
				wfIds,
				actorScope,
				membersRoot: join(stewardRoot, "members"),
				includeDeliverables,
				includeIntegration,
				notFoundPrefix: "Workflow not found:",
				findLive: (targetId) => liveById.get(targetId),
				findArchived: buildDiskArchivedLookup(stewardRoot),
				attachIntegrationPreview: (candidates, options) =>
					attachDiskIntegrationPreview(stewardRoot, projectRoot, actorScope.ownerDept, candidates, undefined, options),
			}),
		);
	}

	if (taskId) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const parsedTarget = parseWfNodeTarget(taskId);
		if (parsedTarget?.nodeId) {
			const rawMembers = diskTeam.members ?? {};
			return withDiagnostics(
				renderSingleWfNodeText({
					wfId: parsedTarget.wfId,
					nodeId: parsedTarget.nodeId,
					actorScope,
					...(projectRoot ? { projectRoot } : {}),
					membersRoot: join(stewardRoot, "members"),
					includeDeliverables,
					detail,
					notFoundPrefix: "Workflow not found:",
					formatMember: (name) => {
						if (name === "boss") return "boss";
						const codename = rawMembers[name]?.codename?.trim();
						return codename ? `${codename}(${name})` : name;
					},
					findLive: (targetId) => liveById.get(targetId),
					findArchived: (targetId) => readDiskArchivedWorkflow(stewardRoot, targetId),
					sampleLiveDigest: (wf) => sampleDiskLiveDigest(stewardRoot, wf),
				}),
			);
		}
		const resolved = resolveVisibleWorkflow({
			id: taskId,
			actorScope,
			findLive: (targetId) => liveById.get(targetId),
			findArchived: (targetId) => readDiskArchivedWorkflow(stewardRoot, targetId),
		});
		if (resolved.kind === "live") {
			const matchedWf = resolved.workflow;
			const isOwner = actorScope.canOwnWorkflow(matchedWf);
			const baseDetail = formatDiskWorkflowDetail(
				matchedWf,
				memberName,
				isOwner,
				stewardRoot,
				includeDeliverables,
				detail,
			);
			if (includeIntegration && detail !== "compact") {
				const preview = attachDiskIntegrationPreview(
					stewardRoot,
					projectRoot,
					actorScope.ownerDept,
					[{ kind: "live", workflow: matchedWf }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) return withDiagnostics(`${baseDetail}\n\n${preview.text}`);
			}
			return withDiagnostics(baseDetail);
		}
		if (resolved.kind === "archived") {
			const baseDetail = renderArchivedWorkflowDetailText(
				resolved.workflow,
				join(stewardRoot, "members"),
				includeDeliverables,
			);
			if (includeIntegration) {
				const preview = attachDiskIntegrationPreview(
					stewardRoot,
					projectRoot,
					actorScope.ownerDept,
					[{ kind: "archived", workflow: resolved.workflow }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) return withDiagnostics(`${baseDetail}\n\n${preview.text}`);
			}
			return withDiagnostics(baseDetail);
		}
		if (resolved.kind === "out_of_scope") {
			return withDiagnostics(`${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`);
		}
		const found = own.find((r) => r.taskId === taskId) ?? delegated.find((r) => r.taskId === taskId);
		if (found) {
			const wt = found.worktreeBranch ? `\nworktree: ${found.worktreeBranch}` : "";
			const foundDeliverablePath = projectRelativePath(found.deliverablePath, projectRoot);
			const deliverableLine = foundDeliverablePath
				? `\nDeliverable: v${typeof found.deliverableVersion === "number" && found.deliverableVersion >= 1 ? Math.floor(found.deliverableVersion) : 1} (${foundDeliverablePath})`
				: "";
			const targetLine = found.target !== memberName ? `\nOwner: ${found.target}` : "";
			const titleLine = found.title ? `\nTitle: ${found.title}` : "";
			const reviewOfLine =
				typeof found.reviewOf === "string" && found.reviewOf.trim()
					? `\nReview of: ${found.reviewOf.trim()}${typeof found.reviewOfVersion === "number" && found.reviewOfVersion >= 1 ? ` (v${Math.floor(found.reviewOfVersion)})` : ""}`
					: "";
			const foundDeps = normalizeTaskDependenciesLenient(found.dependsOn);
			const foundDepBlock = normalizeDependencyBlockLenient(found.dependencyBlock);
			const depsLine = foundDeps
				? `\nDepends on: ${formatDependencySummary(foundDeps)}${found.waitingDependency ? (foundDepBlock ? ` (BLOCKED: ${foundDepBlock.reason})` : " (waiting)") : " (satisfied)"}`
				: "";
			const activeReviewers = delegated.filter(
				(r) =>
					typeof r.reviewOf === "string" &&
					r.reviewOf.trim() === found.taskId &&
					(r.state === "active" || r.state === "queued" || !r.state) &&
					r.reportedDone !== true,
			);
			const reviewStatusLine =
				activeReviewers.length > 0
					? `\nReview status: reviewing (${activeReviewers.map((r) => `${r.target ?? "?"} · ${r.taskId}`).join(", ")})`
					: found.reviewVerdict &&
						  typeof found.reviewVerdict.status === "string" &&
						  typeof found.reviewVerdict.reviewer === "string" &&
						  found.reviewVerdict.reviewer.trim() &&
						  (found.reviewVerdict.forVersion === undefined ||
								found.deliverableVersion === undefined ||
								found.reviewVerdict.forVersion === found.deliverableVersion)
						? `\nReview verdict: ${found.reviewVerdict.status} by ${found.reviewVerdict.reviewerLabel ?? found.reviewVerdict.reviewer}(${found.reviewVerdict.reviewer})${found.reviewVerdict.forVersion ? ` on v${found.reviewVerdict.forVersion}` : ""}${found.reviewVerdict.summary ? ` — ${found.reviewVerdict.summary}` : ""}${found.reviewVerdict.reportPath ? ` (${found.reviewVerdict.reportPath})` : ""}`
						: "";
			const timelineParts: string[] = [];
			const nowTs = Date.now();
			const fmtTsAge = (ms: number | undefined): string | undefined =>
				typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? formatDiskAge(Math.max(0, nowTs - ms)) : undefined;
			const startAge = fmtTsAge(found.startedAt);
			const roundAge =
				typeof found.reworkCount === "number" && found.reworkCount >= 1 ? fmtTsAge(found.roundStartedAt) : undefined;
			const progAge = fmtTsAge(found.lastProgressAt);
			const delAge = fmtTsAge(found.deliveredAt);
			const revStartAge = fmtTsAge(found.reviewStartedAt);
			if (startAge) timelineParts.push(`started ${startAge} ago`);
			if (roundAge) timelineParts.push(`rework #${found.reworkCount} round ${roundAge}`);
			if (progAge && (found.state === "active" || found.state === "queued")) timelineParts.push(`last progress ${progAge} ago`);
			if (delAge) timelineParts.push(`delivered ${delAge} ago`);
			if (revStartAge && typeof found.reviewFinishedAt === "number" && found.reviewFinishedAt >= (found.reviewStartedAt ?? 0)) {
				timelineParts.push(`reviewed in ${formatDiskAge(Math.max(0, found.reviewFinishedAt - found.reviewStartedAt!))}`);
			} else if (revStartAge) {
				timelineParts.push(`review ${revStartAge}`);
			}
			const timelineLine = timelineParts.length > 0 ? `\nTimeline: ${timelineParts.join(" · ")}` : "";
			let parentLine = "";
			if (found.target === memberName && typeof found.parentTaskId === "string" && found.parentTaskId.trim()) {
				const pid = found.parentTaskId.trim();
				const pLive = byId.get(pid);
				const pHist = pLive ? undefined : findParentInHistory(stewardRoot, pid);
				const pTitle = pLive
					? deriveTaskTitle(pLive.title, String(pLive.text ?? ""))
					: pHist
						? deriveTaskTitle(pHist.title, String(pHist.text ?? ""))
						: "";
				parentLine = `\nParent task: ${pid}${pTitle ? ` · ${pTitle}` : ""}`;
			}
			const reworkPart =
				typeof found.lastReworkText === "string" && found.lastReworkText.trim()
					? `\n\n[${REWORK_SECTION_MARKER}]\n${found.lastReworkText.trim()}`
					: "";
			const cleanTaskNotes = Array.isArray(found.notes)
				? found.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				: [];
			const taskNotesPart = cleanTaskNotes.length > 0
				? `\n\n[TASK NOTES]\n${formatNumberedNotes(cleanTaskNotes)}`
				: "";
			const parsedPlan = normalizeStoredPlan(found.plan);
			const planPart = parsedPlan
				? (() => {
						const c = planCounts(parsedPlan);
						return `\n\n[PLAN ${c.done}/${c.total}]\n${renderPlanTreeLines(parsedPlan).join("\n")}`;
					})()
				: "";
			const verificationPart = (() => {
				const vRel = verificationFileRel(String(found.taskId ?? ""));
				const vFile = vRel ? join(stewardRoot, vRel) : "";
				let entries: ReturnType<typeof normalizeVerificationLedgerLenient> extends infer L
					? L extends { entries: infer E }
						? E
						: never
					: never = [];
				// Non-blocking read: a FIFO/special placeholder at the verification file counts as absent.
				const vText = vFile ? readRegularFileSync(vFile) : undefined;
				if (vText !== undefined) {
					try {
						const parsed = normalizeVerificationLedgerLenient(
							JSON.parse(vText) as unknown,
							String(found.taskId ?? ""),
						);
						if (parsed) entries = parsed.entries;
					} catch {
						// Best-effort read.
					}
				}
				if (entries.length === 0) return "";
				const rendered = formatVerificationBlock({
					entries,
				});
				return rendered ? `\n\n${rendered}` : "";
			})();
			const followUpOfLine =
				typeof found.followUpOf === "string" && found.followUpOf.trim()
					? `\nFollow-up of: ${found.followUpOf.trim()}${typeof found.findingRef === "string" && found.findingRef.trim() ? ` (${found.findingRef.trim()})` : ""}`
					: "";
			return withDiagnostics(
				`[TASK ${found.taskId}]${titleLine}\nStatus: ${found.waitingDependency ? (foundDepBlock ? "blocked (dependency)" : "waiting_dependency") : (found.state ?? "active")}\nAssigner: ${found.assignerLabel ?? found.assigner ?? "boss"}${targetLine}${parentLine}${reviewOfLine}${followUpOfLine}${depsLine}${reviewStatusLine}${timelineLine}${wt}${deliverableLine}\n\n${found.text ?? ""}${reworkPart}${taskNotesPart}${planPart}${verificationPart}`,
			);
		}

		// Allow read-only lookup of the direct parent task of one's own open task by taskId (strictly 1 level up; no skipping levels or crossing branches).
		if (directParentIds.has(taskId)) {
			const pLive = byId.get(taskId);
			if (pLive) {
				const pTitle = deriveTaskTitle(pLive.title, String(pLive.text ?? ""));
				// A pointer to the direct parent task must be derived from the current team directory, and only offered when its body matches the ledger byte-for-byte.
				// Do not use `pLive.taskFile`: legacy ledgers may record the default team or an absolute path, and a cross-team read would point members at the wrong contract.
				const pText = String(pLive.text ?? "");
				const pBody = join(stewardRoot, "tasks", `${pLive.taskId}.md`);
				let fileLine = "";
				// Non-blocking read: a FIFO/special placeholder at the task body counts as no body file.
				if (readRegularFileSync(pBody) === pText) fileLine = `\nTask file: ${pBody}`;
				return withDiagnostics(
					`[PARENT TASK ${pLive.taskId}] (direct parent task · read-only)\nTitle: ${pTitle}\nStatus: ${pLive.state ?? "active"}\nOwner: ${pLive.target ?? "boss"}\nAssigner: ${pLive.assignerLabel ?? pLive.assigner ?? "boss"}${fileLine}\n\n${pLive.text ?? ""}`,
				);
			}
			const pHist = findParentInHistory(stewardRoot, taskId);
			if (pHist) {
				const pTitle = deriveTaskTitle(pHist.title, String(pHist.text ?? ""));
				const summaryPart = pHist.summary ? `\n\n[Finish summary]\n${pHist.summary}` : "";
				return withDiagnostics(
					`[PARENT TASK ${pHist.taskId}] (direct parent task · finished ${pHist.outcome ?? "done"})\nTitle: ${pTitle}\nOwner: ${pHist.target ?? "boss"}\nAssigner: ${pHist.assignerLabel ?? pHist.assigner ?? "boss"}\n\n${pHist.text ?? ""}${summaryPart}`,
				);
			}
		}

		return withDiagnostics(`${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`);
	}

	const appendDiskDeliverablesIfIncluded = (text: string): string => {
		if (!includeDeliverables) return text;
		const membersRoot = join(stewardRoot, "members");
		const delivBlocks: string[] = [];
		for (const wf of ownedWorkflows) {
			if (wf.status !== "awaiting_settlement" && wf.status !== "blocked") continue;
			for (const id of wf.nodeOrder) {
				const n = wf.nodes[id];
				if (!n?.outputPath) continue;
				const body = readContainedDeliverableBody(membersRoot, n.outputPath);
				if (body) delivBlocks.push(`--- [${wf.id}/${id}] ---\n${body}`);
			}
		}
		return delivBlocks.length > 0 ? `${text}\n\n[DELIVERABLES]\n${delivBlocks.join("\n")}` : text;
	};
	if (section === "ready") {
		if (detail === "compact") {
			const compactSnap = buildDiskOverviewJsonSnapshot({
				stewardRoot,
				diskTeam,
				actorScope,
				memberName,
				role,
				section: "ready",
				allTasks: all,
				own,
				delegated,
				allWorkflows,
				ownedWorkflows,
				visibleWorkflows,
				now: Date.now(),
				includeSettlementDetails: true,
				includeOutput: true,
				detail: "standard",
				includeCapacity: true,
			});
			return withDiagnostics(
				renderCompactOverviewText({
					workflows: compactSnap.workflows ?? [],
					departments: compactSnap.departments,
					capacity: compactSnap.capacity,
				}),
			);
		}
		const wfReady = formatDiskWorkflowReadyOrDecisions(ownedWorkflows, "[READY]", stewardRoot, diskTeam, all);
		const deptOutputsBlock = formatDepartmentOutputsForReady(collectDiskSubDeptDeliveryReports(stewardRoot, actorScope));
		return withDiagnostics(
			appendDiskDeliverablesIfIncluded(mergeDiskWorkflowQueue("[READY]", wfReady, formatDiskReadyQueue(stewardRoot, delegated), deptOutputsBlock)),
		);
	}
	if (section === "decisions") {
		if (detail === "compact") {
			const compactSnap = buildDiskOverviewJsonSnapshot({
				stewardRoot,
				diskTeam,
				actorScope,
				memberName,
				role,
				section: "decisions",
				allTasks: all,
				own,
				delegated,
				allWorkflows,
				ownedWorkflows,
				visibleWorkflows,
				now: Date.now(),
				includeSettlementDetails: true,
				includeOutput: true,
				detail: "standard",
				includeCapacity: true,
			});
			return withDiagnostics(
				renderCompactOverviewText({
					workflows: compactSnap.workflows ?? [],
					departments: compactSnap.departments,
					capacity: compactSnap.capacity,
				}),
			);
		}
		const wfDec = formatDiskWorkflowReadyOrDecisions(ownedWorkflows, "[DECISIONS]", stewardRoot, diskTeam, all);
		const deptOutputsBlock = formatDepartmentOutputsForReady(collectDiskSubDeptDeliveryReports(stewardRoot, actorScope));
		return withDiagnostics(
			appendDiskDeliverablesIfIncluded(mergeDiskWorkflowQueue("[DECISIONS]", wfDec, formatDiskDecisionsQueue(stewardRoot, delegated), deptOutputsBlock)),
		);
	}

	if (section === "capabilities") {
		const rawMembers = diskTeam.members ?? {};
		const dept = (rawMembers[memberName]?.department ?? "").trim();
		const pauseState = parsePauseStateJson(readRegularFileSync(join(stewardRoot, PAUSE_STATE_FILE)), rawMembers);
		const paused = pauseState.teamPaused;
		const readOnlyTask = own.some((r) => r.state === "active" && r.readOnly === true && r.waitingDependency !== true);
		const deliveredFrozen = own.find((r) => r.state === "pending_review" || (r.reportedDone === true && r.state !== "active" && r.state !== "queued"));
		// See the JSON branch above: department worktree ids can be hashed (`dept-u-<hash>`), so look the department up by name.
		const deptWtPath = role === "manager" && dept ? findDiskDeptWorktreePath(stewardRoot, dept) : undefined;
		const departmentWorktreeRequired = role === "manager" && Boolean(projectRoot && existsSync(join(projectRoot, ".git"))) && !deptWtPath;
		return withDiagnostics(
			formatCapabilitiesText(
				buildCapabilitiesSnapshot({
					role: role ?? "worker",
					department: dept,
					codemode: codemodeEnabled ?? true,
					paused,
					departmentWorktreeRequired,
					readOnlyTask,
					...(deliveredFrozen ? { deliveredFrozenTaskId: deliveredFrozen.taskId } : {}),
					...(liveRegistry ? { liveRegistry } : {}),
				}),
			),
		);
	}

	const changesKey = diskWfChangesKey(stewardRoot, memberName);
	let baselineResetBanner = "";
	const lightSnap = buildDiskOverviewJsonSnapshot({
		stewardRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section: "all",
		allTasks: all,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now: Date.now(),
		includeSettlementDetails: false,
		includeCapacity: true,
	});
	if (section === "changes") {
		const currChange = buildWfChangeSnapshot(lightSnap);
		const prev = diskWfChangesTracker.get(changesKey);
		writeDiskWfChangesBaseline(changesKey, currChange);
		if (prev) {
			const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
			const diff = diffWfChangeSnapshots(prev, currChange, buildDiskArchivedWorkflowStatusMap(stewardRoot, removedWfIds));
			return withDiagnostics(formatWfChangesText(diff));
		}
		baselineResetBanner = "[CHANGES] Baseline initialized — showing current snapshot.\n\n";
	} else {
		writeDiskWfChangesBaseline(changesKey, buildWfChangeSnapshot(lightSnap));
	}

	if (detail === "compact") {
		const compactSnap = buildDiskOverviewJsonSnapshot({
			stewardRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			section: "all",
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			now: Date.now(),
			includeSettlementDetails: true,
			includeOutput: true,
			detail: "standard",
			includeCapacity: true,
		});
		const rendered = renderCompactOverviewText({
			workflows: compactSnap.workflows ?? [],
			departments: compactSnap.departments,
			capacity: compactSnap.capacity,
			showDepartmentsCapacity: true,
		});
		return withDiagnostics(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered);
	}

	const formatDiskInlinePlan = (raw: unknown): string => {
		const parsed = normalizeStoredPlan(raw);
		if (!parsed) return "";
		const c = planCounts(parsed);
		return ` [plan ${c.done}/${c.total}${c.current ? ` · ${c.current}` : ""}]`;
	};

	const sections: string[] = [];
	if (role === "manager" && actorScope.ownerDept) {
		const selfCodename = diskTeam.members?.[memberName]?.codename?.trim() || memberName;
		const wfLoad = computeOwnedWorkflowLoad(ownedWorkflows);
		const mgrOrg = renderDiskManagerOrgOverviewText({
			department: actorScope.ownerDept,
			managerCodename: selfCodename,
			departments: lightSnap.departments ?? [],
			pools: lightSnap.pools ?? [],
			members: lightSnap.members ?? [],
			capacity: lightSnap.capacity,
			readyWorkflows: wfLoad.readyWorkflows,
			blockedWorkflows: wfLoad.blockedWorkflows,
		});
		if (mgrOrg) sections.push(mgrOrg);
	}
	const ownedWfIds = new Set(ownedWorkflows.map((wf) => wf.id));
	if (ownedWorkflows.length > 0) {
		sections.push(
			`[WORKFLOWS (${ownedWorkflows.length})]\n${ownedWorkflows.map((wf) => renderWorkflowSummaryLine(wf)).join("\n")}`,
		);
	}
	if (own.length === 0) {
		sections.push("[MY TASKS]\nNo unclosed tasks.");
	} else {
		const lines = [`[MY TASKS ${own.length}]`];
		for (const r of own) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const parentTag = r.parentTaskId ? ` parent=${r.parentTaskId}` : "";
			const label = r.title ? r.title : clipText(resolveTaskGoal(r).replace(/\s+/g, " ").trim(), 160);
			lines.push(`- ${r.taskId} [${r.state ?? "active"}] from=${r.assignerLabel ?? r.assigner ?? "boss"}${parentTag}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
		}
		sections.push(lines.join("\n"));
	}
	// In default overview (`section !== "all"`), omit delegated step tasks already represented in `[WORKFLOWS]`.
	const visibleDelegated =
		section !== "all" && ownedWfIds.size > 0
			? delegated.filter((r) => typeof r.workflowId !== "string" || !ownedWfIds.has(r.workflowId))
			: delegated;
	if (visibleDelegated.length > 0) {
		const lines = [`[DELEGATED TASKS ${visibleDelegated.length}]`];
		const waitingLines: string[] = [];
		for (const r of visibleDelegated) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const label = r.title ? r.title : clipText(resolveTaskGoal(r).replace(/\s+/g, " ").trim(), 140);
			const deps = normalizeTaskDependenciesLenient(r.dependsOn);
			const depBlock = normalizeDependencyBlockLenient(r.dependencyBlock);
			const stateLabel = r.waitingDependency ? (depBlock ? "blocked:dep" : "waiting:dep") : (r.state ?? "active");
			lines.push(`- ${r.taskId} [${stateLabel}] to=${r.target}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
			if (r.waitingDependency && !depBlock && deps) {
				waitingLines.push(`  ${r.taskId} -> ${formatDependencySummary(deps)}`);
			}
		}
		sections.push(lines.join("\n"));
		if (waitingLines.length > 0) {
			sections.push(`[WAITING DEPENDENCY]\n${waitingLines.join("\n")}`);
		}
	}
	const rendered = sections.join("\n\n");
	return withDiagnostics(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered);
}
