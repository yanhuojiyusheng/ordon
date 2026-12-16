/**
 * Objective per-member capability & completion profiles (`.pi/steward/teams/<name>/member-profiles.json`).
 *
 * Records only verifiable facts — familiar modules (derived from real modified/reviewed paths), completed task counts,
 * first-pass acceptance counts, cumulative rework counts, and recent completed task titles — with zero subjective scoring.
 *
 * Strip-types safe: loaded directly by Node `--experimental-strip-types` through `src/rack/member-tasks.ts`, so every
 * relative value import keeps its `.ts` suffix and pulls no heavy dependencies.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import { withPathLock } from "../project/lock.ts";
import { deriveTaskTitle, parseTaskBrief, writeScopeEntryPath } from "./brief.ts";
import { parseReviewVerdict, type ReviewVerdictStatus } from "./deliverable.ts";
import { clipText, redactCommandSecrets } from "./report.ts";

export const MEMBER_PROFILES_FILENAME = "member-profiles.json";
export const PROFILE_NOT_FOUND_PREFIX = "Member profile not found: ";
export const PROFILE_DIRECT_CHAIN_PREFIX = "Direct-chain boundary: ";
const MEMBER_PROFILES_LOCK_FILE = "member-profiles.sqlite";
const MAX_STORED_MODULES = 32;
const MAX_STORED_RECENT_TASKS = 10;
const MAX_METRIC_SAMPLES = 30;
const MAX_ADOPTED_REVIEW_IDS = 50;
const MIN_PERCENT_SAMPLE = 3;
const MAX_RECENT_TITLE_CHARS = 64;
const CONTAINER_DIRS = new Set(["src", "test", "tests", "lib", "app", "apps", "packages", "pkg", "modules", "internal", "cmd"]);
const IGNORED_PATH_PREFIXES = [".pi/steward", ".steward", "node_modules", ".git"];
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;
const ROOT_CONFIG_RE = /\.(?:json|ya?ml|toml|ini|lock|cjs|mjs|config\.[A-Za-z0-9]+)$/i;

export interface MemberModuleStat {
	count: number;
	lastAt: number;
}

export interface MemberReviewStats {
	/** Total completed review tasks (`reviewOf` tasks or `reviewer`-role completions). */
	reviewedCount: number;
	/** Reviews whose verdict flagged concrete issues (`changes_required` or `gaps_found`). */
	flaggedCount: number;
	/** Flagged reviews that led to a superior `rework_task` or `finish_task(cancelled)` on the subject task (deduped by reviewTaskId). */
	adoptedCount: number;
	/** Bounded list of reviewTaskIds already credited to `adoptedCount` (prevents double counting). */
	adoptedReviewIds?: string[];
}

export interface MemberRecentWork {
	taskId: string;
	title: string;
	finishedAt: number;
	reworked?: boolean;
	modules?: string[];
	durationMs?: number;
	tokens?: number;
	firstCheckPassed?: boolean;
	reviewVerdict?: ReviewVerdictStatus;
	reviewAdopted?: boolean;
}

export interface MemberProfileRecord {
	name: string;
	generation: number;
	doneCount: number;
	firstPassCount: number;
	reworkCount: number;
	/** Tasks with objective programmatic check evidence (acceptance checks or cached verification). */
	checkSampleCount?: number;
	/** Subset of `checkSampleCount` whose first-round programmatic checks passed with zero failures. */
	firstCheckPassCount?: number;
	/** Rolling window (up to 30 most recent) of task execution durations in ms (for median calculation). */
	durationSamples?: number[];
	/** Rolling window (up to 30 most recent) of total tokens consumed (`usage.total`, matching `/steward cost`, for median calculation). */
	tokenSamples?: number[];
	/** Objective review-specific metrics (populated for `reviewOf` tasks and `reviewer`-role completions). */
	reviewStats?: MemberReviewStats;
	modules: Record<string, MemberModuleStat>;
	recentTasks: MemberRecentWork[];
	updatedAt: number;
}

export interface MemberProfilesStore {
	version: 1;
	/** Keyed by `${name}#${generation}` so rehired same-name generations never inherit a predecessor's profile. */
	profiles: Record<string, MemberProfileRecord>;
}

export interface ProfileCompletionInput {
	taskId: string;
	target: string;
	generation: number;
	/** Optional role of the target member (used to attribute reviewer tasks when `reviewOf` is absent). */
	role?: string;
	title?: string;
	text?: string;
	finishedAt: number;
	reworkCount: number;
	touchedFiles?: readonly string[];
	fallbackPaths?: readonly string[];
	/** Objective task execution duration in ms (accumulated active duration from metrics, or phase fallback). */
	durationMs?: number;
	/** Objective total tokens consumed by this task (`usage.total`, consistent with `/steward cost`). */
	tokens?: number;
	/** Objective first-round programmatic check result (`true` = all passed on first delivery, `false` = failed, `undefined` = no checks). */
	firstCheckPassed?: boolean;
	/** `true` when this task was a formal `reviewOf` task (or reviewer-role review). */
	isReview?: boolean;
	/** Parsed review verdict when `isReview` is true. */
	reviewVerdict?: ReviewVerdictStatus;
}

export interface MemberProfileStoragePaths {
	profilesPath: string;
	lockDir: string;
	historyPaths?: readonly string[];
	metricsPaths?: readonly string[];
}

export function profileStorageOf(paths: {
	memberProfiles: string;
	locks: string;
	taskHistory: string;
	metrics?: string;
	root: string;
}): MemberProfileStoragePaths {
	const metricsPaths = [
		...(paths.metrics ? [paths.metrics] : [join(paths.root, "logs", "metrics.jsonl")]),
		join(paths.root, "metrics.jsonl"),
	];
	return {
		profilesPath: paths.memberProfiles,
		lockDir: paths.locks,
		historyPaths: [paths.taskHistory, join(paths.root, "task-history.jsonl")],
		metricsPaths,
	};
}

export function profileKey(name: string, generation = 1): string {
	const cleanGen = Number.isFinite(generation) && generation >= 1 ? Math.floor(generation) : 1;
	return `${name.trim()}#${cleanGen}`;
}

function emptyStore(): MemberProfilesStore {
	return { version: 1, profiles: {} };
}

function stripLineLocator(raw: string): string {
	return raw.trim().replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/i, "");
}

/**
 * Derive a compact module name from a repo-relative path or glob pattern (e.g., `src/team/approval.ts` -> `team`,
 * `test/workflow/write-scope.test.ts` -> `workflow`, `packages/core/index.ts` -> `core`, `docs/DESIGN.md` -> `docs`).
 */
export function extractModuleFromPath(rawPath: string): string | undefined {
	const cleaned = stripLineLocator(rawPath)
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	if (!cleaned) return undefined;
	for (const ignored of IGNORED_PATH_PREFIXES) {
		if (cleaned === ignored || cleaned.startsWith(`${ignored}/`)) return undefined;
	}
	const segments = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.length === 0 || segments.includes("..")) return undefined;
	const first = segments[0]!;
	if (/[*?[\]]/.test(first)) return undefined;
	if (segments.length === 1) {
		if (/\.md$/i.test(first)) return "docs";
		if (ROOT_CONFIG_RE.test(first)) return "config";
		if (FILE_EXT_RE.test(first)) return "root";
		return first;
	}
	if (CONTAINER_DIRS.has(first.toLowerCase())) {
		const second = segments[1]!;
		if (/[*?[\]]/.test(second)) return first;
		// `src/index.ts` (file directly inside `src/`) -> `src`; `src/team/` or `src/team/approval.ts` -> `team`.
		if (segments.length === 2 && FILE_EXT_RE.test(second)) return first;
		return second;
	}
	return first;
}

/** Extract deduplicated module labels touched by a single task (capped at 12 per task). */
export function extractModulesFromPaths(paths: readonly string[] | undefined): string[] {
	if (!paths || paths.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of paths) {
		if (typeof raw !== "string") continue;
		const mod = extractModuleFromPath(raw);
		if (!mod) continue;
		const key = mod.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(mod);
		if (out.length >= 12) break;
	}
	return out;
}

function sanitizeModuleMap(raw: unknown): Record<string, MemberModuleStat> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const entries: Array<[string, MemberModuleStat]> = [];
	for (const [mod, stat] of Object.entries(raw as Record<string, unknown>)) {
		const cleanMod = mod.trim();
		if (!cleanMod || !stat || typeof stat !== "object" || Array.isArray(stat)) continue;
		const countRaw = (stat as { count?: unknown }).count;
		const lastAtRaw = (stat as { lastAt?: unknown }).lastAt;
		const count = typeof countRaw === "number" && Number.isFinite(countRaw) && countRaw >= 1 ? Math.floor(countRaw) : 0;
		const lastAt = typeof lastAtRaw === "number" && Number.isFinite(lastAtRaw) && lastAtRaw >= 0 ? Math.floor(lastAtRaw) : 0;
		if (count > 0) entries.push([cleanMod, { count, lastAt }]);
	}
	entries.sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]));
	const bounded: Record<string, MemberModuleStat> = {};
	for (const [mod, stat] of entries.slice(0, MAX_STORED_MODULES)) {
		bounded[mod] = stat;
	}
	return bounded;
}

const VALID_REVIEW_VERDICTS = new Set<ReviewVerdictStatus>(["accepted", "changes_required", "gaps_found", "reviewed"]);

function sanitizeNumberSamples(raw: unknown, maxCount = MAX_METRIC_SAMPLES, allowZero = false): number[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: number[] = [];
	for (const item of raw) {
		if (typeof item !== "number" || !Number.isFinite(item)) continue;
		if (allowZero ? item < 0 : item <= 0) continue;
		out.push(Math.round(item));
	}
	if (out.length === 0) return undefined;
	return out.slice(-maxCount);
}

function sanitizeReviewStats(raw: unknown): MemberReviewStats | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const reviewedCount = typeof obj.reviewedCount === "number" && Number.isFinite(obj.reviewedCount) && obj.reviewedCount >= 0
		? Math.floor(obj.reviewedCount)
		: 0;
	const flaggedCount = typeof obj.flaggedCount === "number" && Number.isFinite(obj.flaggedCount) && obj.flaggedCount >= 0
		? Math.min(reviewedCount, Math.floor(obj.flaggedCount))
		: 0;
	const adoptedCount = typeof obj.adoptedCount === "number" && Number.isFinite(obj.adoptedCount) && obj.adoptedCount >= 0
		? Math.min(flaggedCount, Math.floor(obj.adoptedCount))
		: 0;
	const adoptedReviewIds = Array.isArray(obj.adoptedReviewIds)
		? obj.adoptedReviewIds
				.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				.map((id) => id.trim())
				.slice(-MAX_ADOPTED_REVIEW_IDS)
		: undefined;
	if (reviewedCount === 0 && flaggedCount === 0 && adoptedCount === 0) return undefined;
	return {
		reviewedCount,
		flaggedCount,
		adoptedCount,
		...(adoptedReviewIds?.length ? { adoptedReviewIds } : {}),
	};
}

function sanitizeRecentTasks(raw: unknown): MemberRecentWork[] {
	if (!Array.isArray(raw)) return [];
	const out: MemberRecentWork[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const title = typeof rec.title === "string" ? rec.title.trim() : "";
		const finishedAt = typeof rec.finishedAt === "number" && Number.isFinite(rec.finishedAt) && rec.finishedAt >= 0
			? Math.floor(rec.finishedAt)
			: 0;
		if (!taskId || !title) continue;
		const modules = Array.isArray(rec.modules)
			? rec.modules.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim()).slice(0, 6)
			: undefined;
		const durationMs =
			typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
				? Math.round(rec.durationMs)
				: undefined;
		const tokens =
			typeof rec.tokens === "number" && Number.isFinite(rec.tokens) && rec.tokens > 0
				? Math.round(rec.tokens)
				: undefined;
		const firstCheckPassed = typeof rec.firstCheckPassed === "boolean" ? rec.firstCheckPassed : undefined;
		const reviewVerdict =
			typeof rec.reviewVerdict === "string" && VALID_REVIEW_VERDICTS.has(rec.reviewVerdict as ReviewVerdictStatus)
				? (rec.reviewVerdict as ReviewVerdictStatus)
				: undefined;
		out.push({
			taskId,
			title: clipText(redactCommandSecrets(title), MAX_RECENT_TITLE_CHARS),
			finishedAt,
			...(rec.reworked === true ? { reworked: true } : {}),
			...(modules && modules.length > 0 ? { modules } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(tokens !== undefined ? { tokens } : {}),
			...(firstCheckPassed !== undefined ? { firstCheckPassed } : {}),
			...(reviewVerdict ? { reviewVerdict } : {}),
			...(rec.reviewAdopted === true ? { reviewAdopted: true } : {}),
		});
		if (out.length >= MAX_STORED_RECENT_TASKS) break;
	}
	return out;
}

function sanitizeProfileRecord(raw: unknown): MemberProfileRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const name = typeof obj.name === "string" ? obj.name.trim() : "";
	if (!name || name === "boss") return undefined;
	const generation = typeof obj.generation === "number" && Number.isFinite(obj.generation) && obj.generation >= 1
		? Math.floor(obj.generation)
		: 1;
	const doneCount = typeof obj.doneCount === "number" && Number.isFinite(obj.doneCount) && obj.doneCount >= 0
		? Math.floor(obj.doneCount)
		: 0;
	const firstPassCount = typeof obj.firstPassCount === "number" && Number.isFinite(obj.firstPassCount) && obj.firstPassCount >= 0
		? Math.min(doneCount, Math.floor(obj.firstPassCount))
		: 0;
	const reworkCount = typeof obj.reworkCount === "number" && Number.isFinite(obj.reworkCount) && obj.reworkCount >= 0
		? Math.floor(obj.reworkCount)
		: 0;
	const checkSampleCount =
		typeof obj.checkSampleCount === "number" && Number.isFinite(obj.checkSampleCount) && obj.checkSampleCount > 0
			? Math.floor(obj.checkSampleCount)
			: undefined;
	const firstCheckPassCount =
		checkSampleCount !== undefined &&
		typeof obj.firstCheckPassCount === "number" &&
		Number.isFinite(obj.firstCheckPassCount) &&
		obj.firstCheckPassCount >= 0
			? Math.min(checkSampleCount, Math.floor(obj.firstCheckPassCount))
			: checkSampleCount !== undefined
				? 0
				: undefined;
	const durationSamples = sanitizeNumberSamples(obj.durationSamples, MAX_METRIC_SAMPLES, false);
	const tokenSamples = sanitizeNumberSamples(obj.tokenSamples, MAX_METRIC_SAMPLES, false);
	const reviewStats = sanitizeReviewStats(obj.reviewStats);
	const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
		? Math.floor(obj.updatedAt)
		: 0;
	return {
		name,
		generation,
		doneCount,
		firstPassCount,
		reworkCount,
		...(checkSampleCount !== undefined ? { checkSampleCount, firstCheckPassCount: firstCheckPassCount ?? 0 } : {}),
		...(durationSamples ? { durationSamples } : {}),
		...(tokenSamples ? { tokenSamples } : {}),
		...(reviewStats ? { reviewStats } : {}),
		modules: sanitizeModuleMap(obj.modules),
		recentTasks: sanitizeRecentTasks(obj.recentTasks),
		updatedAt,
	};
}

export type MemberProfilesStoreErrorReason = "corrupt" | "unsupported-version";

export class MemberProfilesStoreError extends Error {
	readonly reason: MemberProfilesStoreErrorReason;

	constructor(reason: MemberProfilesStoreErrorReason, message: string) {
		super(message);
		this.name = "MemberProfilesStoreError";
		this.reason = reason;
	}
}

type ParsedStore =
	| { ok: true; store: MemberProfilesStore }
	| { ok: false; reason: MemberProfilesStoreErrorReason; message: string };

function parseStoreJson(rawText: string, profilesPath: string): ParsedStore {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		return {
			ok: false,
			reason: "corrupt",
			message: `Cannot parse member profiles ${profilesPath}: ${(error as Error).message}`,
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	const raw = parsed as { version?: unknown; profiles?: unknown };
	if (raw.version !== 1) {
		if (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version > 1) {
			return {
				ok: false,
				reason: "unsupported-version",
				message: `Unsupported member profiles version ${raw.version} in ${profilesPath}; refusing to overwrite`,
			};
		}
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	if (!raw.profiles || typeof raw.profiles !== "object" || Array.isArray(raw.profiles)) {
		return { ok: false, reason: "corrupt", message: `Invalid member profiles format: ${profilesPath}` };
	}
	const profiles: Record<string, MemberProfileRecord> = {};
	for (const value of Object.values(raw.profiles as Record<string, unknown>)) {
		const clean = sanitizeProfileRecord(value);
		if (!clean) continue;
		profiles[profileKey(clean.name, clean.generation)] = clean;
	}
	return { ok: true, store: { version: 1, profiles } };
}

function appendBoundedSample(existing: number[] | undefined, value: number | undefined): number[] | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return existing;
	const next = [...(existing ?? []), Math.round(value)];
	return next.length > MAX_METRIC_SAMPLES ? next.slice(-MAX_METRIC_SAMPLES) : next;
}

/** Compute the integer median of positive numeric samples (returns `undefined` when empty). */
export function computeMedian(samples: readonly number[] | undefined): number | undefined {
	if (!samples || samples.length === 0) return undefined;
	const valid = samples.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0).sort((a, b) => a - b);
	if (valid.length === 0) return undefined;
	const mid = Math.floor(valid.length / 2);
	if (valid.length % 2 === 1) return Math.round(valid[mid]!);
	return Math.round((valid[mid - 1]! + valid[mid]!) / 2);
}

/** Compact human-readable duration (`<1s`, `45s`, `4m32s`, `1h12m`), zero external deps for strip-types safety. */
export function formatProfileDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "<1s";
	if (ms < 1_000) return "<1s";
	const totalSec = Math.round(ms / 1_000);
	if (totalSec < 60) return `${totalSec}s`;
	const totalMin = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	if (totalMin < 60) return sec > 0 ? `${totalMin}m${String(sec).padStart(2, "0")}s` : `${totalMin}m`;
	const hours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	return remMin > 0 ? `${hours}h${String(remMin).padStart(2, "0")}m` : `${hours}h`;
}

/** Compact human-readable token count (`850`, `18.4k`, `1.25M`), matching `/steward cost` `usage.total`. */
export function formatProfileTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens < 1_000) return String(Math.round(tokens));
	if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function isFlaggedVerdict(verdict: ReviewVerdictStatus | undefined): boolean {
	return verdict === "changes_required" || verdict === "gaps_found";
}

function applyCompletionToStore(store: MemberProfilesStore, input: ProfileCompletionInput): void {
	const name = input.target.trim();
	const taskId = input.taskId.trim();
	if (!name || name === "boss" || !taskId) return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	const key = profileKey(name, generation);
	const finishedAt = Number.isFinite(input.finishedAt) && input.finishedAt >= 0 ? Math.floor(input.finishedAt) : Date.now();
	const reworkCount = Number.isFinite(input.reworkCount) && input.reworkCount > 0 ? Math.floor(input.reworkCount) : 0;
	const existing = store.profiles[key] ?? {
		name,
		generation,
		doneCount: 0,
		firstPassCount: 0,
		reworkCount: 0,
		modules: {},
		recentTasks: [],
		updatedAt: 0,
	};
	// Duplicate suppression is intentionally bounded to recentTasks (10): production callers record once after ledger commit;
	// replaying an older completion beyond this window is not supported rather than keeping an unbounded task-id set.
	if (existing.recentTasks.some((item) => item.taskId === taskId)) {
		store.profiles[key] = existing;
		return;
	}
	existing.doneCount += 1;
	if (reworkCount === 0) existing.firstPassCount += 1;
	existing.reworkCount += reworkCount;
	existing.updatedAt = Math.max(existing.updatedAt, finishedAt);

	if (typeof input.firstCheckPassed === "boolean") {
		existing.checkSampleCount = (existing.checkSampleCount ?? 0) + 1;
		existing.firstCheckPassCount = (existing.firstCheckPassCount ?? 0) + (input.firstCheckPassed ? 1 : 0);
	}
	const cleanDuration =
		typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs > 0
			? Math.round(input.durationMs)
			: undefined;
	const cleanTokens =
		typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens > 0
			? Math.round(input.tokens)
			: undefined;
	const nextDurations = appendBoundedSample(existing.durationSamples, cleanDuration);
	if (nextDurations) existing.durationSamples = nextDurations;
	const nextTokens = appendBoundedSample(existing.tokenSamples, cleanTokens);
	if (nextTokens) existing.tokenSamples = nextTokens;

	const isReviewTask = input.isReview === true || input.role === "reviewer";
	const cleanVerdict =
		input.reviewVerdict && VALID_REVIEW_VERDICTS.has(input.reviewVerdict) ? input.reviewVerdict : undefined;
	if (isReviewTask) {
		const prevStats = existing.reviewStats ?? { reviewedCount: 0, flaggedCount: 0, adoptedCount: 0 };
		prevStats.reviewedCount += 1;
		if (isFlaggedVerdict(cleanVerdict)) prevStats.flaggedCount += 1;
		existing.reviewStats = prevStats;
	}

	const sourcePaths =
		input.touchedFiles && input.touchedFiles.length > 0
			? input.touchedFiles
			: input.fallbackPaths && input.fallbackPaths.length > 0
				? input.fallbackPaths
				: [];
	const modules = extractModulesFromPaths(sourcePaths);
	for (const mod of modules) {
		const prev = existing.modules[mod];
		existing.modules[mod] = {
			count: (prev?.count ?? 0) + 1,
			lastAt: Math.max(prev?.lastAt ?? 0, finishedAt),
		};
	}
	existing.modules = sanitizeModuleMap(existing.modules);

	const rawTitle = deriveTaskTitle(input.title, input.text ?? "") || input.taskId;
	const cleanTitle = clipText(redactCommandSecrets(rawTitle).replace(/\s+/g, " ").trim(), MAX_RECENT_TITLE_CHARS);
	const recentEntry: MemberRecentWork = {
		taskId: input.taskId.trim(),
		title: cleanTitle || input.taskId.trim(),
		finishedAt,
		...(reworkCount > 0 ? { reworked: true } : {}),
		...(modules.length > 0 ? { modules: modules.slice(0, 4) } : {}),
		...(cleanDuration !== undefined ? { durationMs: cleanDuration } : {}),
		...(cleanTokens !== undefined ? { tokens: cleanTokens } : {}),
		...(typeof input.firstCheckPassed === "boolean" ? { firstCheckPassed: input.firstCheckPassed } : {}),
		...(isReviewTask && cleanVerdict ? { reviewVerdict: cleanVerdict } : {}),
	};
	const deduped = [recentEntry, ...existing.recentTasks.filter((item) => item.taskId !== recentEntry.taskId)];
	deduped.sort((a, b) => b.finishedAt - a.finishedAt);
	existing.recentTasks = deduped.slice(0, MAX_STORED_RECENT_TASKS);
	store.profiles[key] = existing;
}

/** Read accumulated per-task `(durationMs, tokens)` from `metrics.jsonl` for one-time cold-start backfill. */
function readMetricsMapForBackfill(
	metricsPaths: readonly string[] | undefined,
): Map<string, { durationMs: number; tokens: number }> {
	const map = new Map<string, { durationMs: number; tokens: number }>();
	if (!metricsPaths || metricsPaths.length === 0) return map;
	for (const file of metricsPaths) {
		if (!file || !existsSync(file)) continue;
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const rec = JSON.parse(line) as Record<string, unknown>;
				const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
				const member = typeof rec.member === "string" ? rec.member.trim() : "";
				if (!taskId || !member || member === "boss") continue;
				const dur = typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs > 0 ? rec.durationMs : 0;
				const usage = rec.usage as Record<string, unknown> | undefined;
				const totalTok =
					usage && typeof usage.total === "number" && Number.isFinite(usage.total) && usage.total > 0
						? usage.total
						: 0;
				if (dur <= 0 && totalTok <= 0) continue;
				const compositeKey = `${member}\0${taskId}`;
				const prev = map.get(compositeKey) ?? { durationMs: 0, tokens: 0 };
				prev.durationMs += dur;
				prev.tokens += totalTok;
				map.set(compositeKey, prev);
			} catch {
				// Skip corrupt JSONL line.
			}
		}
	}
	return map;
}

/**
 * One-time cold-start backfill from `task-history.jsonl` (enriched with `metrics.jsonl` when present) when `member-profiles.json` does not exist yet.
 * Once `member-profiles.json` exists on disk (even empty after a user reset), backfill never runs again.
 */
function backfillFromHistoryPaths(
	historyPaths: readonly string[] | undefined,
	excludeTaskId?: string,
	metricsPaths?: readonly string[],
): MemberProfilesStore {
	const store = emptyStore();
	if (!historyPaths || historyPaths.length === 0) return store;
	const metricsByTask = readMetricsMapForBackfill(metricsPaths);
	const seenTaskIds = new Set<string>(excludeTaskId ? [excludeTaskId.trim()] : []);
	const parsedRows: ProfileCompletionInput[] = [];
	for (const file of historyPaths) {
		if (!file || !existsSync(file)) continue;
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		for (const line of content.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const rec = JSON.parse(line) as Record<string, unknown>;
				if (rec.outcome !== "done") continue;
				const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
				const target = typeof rec.target === "string" ? rec.target.trim() : "";
				if (!taskId || !target || target === "boss" || seenTaskIds.has(taskId)) continue;
				seenTaskIds.add(taskId);
				const generation =
					typeof rec.targetGeneration === "number" && Number.isFinite(rec.targetGeneration) && rec.targetGeneration >= 1
						? Math.floor(rec.targetGeneration)
						: 1;
				const finishedAt =
					typeof rec.finishedAt === "number" && Number.isFinite(rec.finishedAt) && rec.finishedAt >= 0
						? Math.floor(rec.finishedAt)
						: 0;
				const explicitRework =
					typeof rec.reworkCount === "number" && Number.isFinite(rec.reworkCount) && rec.reworkCount >= 0
						? Math.floor(rec.reworkCount)
						: undefined;
				const delVer =
					typeof rec.deliverableVersion === "number" && Number.isFinite(rec.deliverableVersion) && rec.deliverableVersion >= 1
						? Math.floor(rec.deliverableVersion)
						: 1;
				const reworkCount = explicitRework ?? Math.max(0, delVer - 1);
				const touchedFiles = Array.isArray(rec.touchedFiles)
					? rec.touchedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
					: undefined;
				const text = typeof rec.text === "string" ? rec.text : "";
				let fallbackPaths: string[] | undefined;
				if (!touchedFiles?.length && text) {
					const parsed = parseTaskBrief(text);
					const scopePaths = (parsed.brief.writeScope ?? [])
						.map(writeScopeEntryPath)
						.filter((p): p is string => Boolean(p));
					const combined = [...scopePaths, ...(parsed.brief.files ?? [])];
					if (combined.length > 0) fallbackPaths = combined;
				}
				const metric = metricsByTask.get(`${target}\0${taskId}`);
				const phaseDuration =
					typeof rec.startedAt === "number" && typeof rec.deliveredAt === "number" && rec.deliveredAt > rec.startedAt
						? rec.deliveredAt - rec.startedAt
						: typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs > 0
							? rec.durationMs
							: undefined;
				const durationMs = metric && metric.durationMs > 0 ? metric.durationMs : phaseDuration;
				const tokens = metric && metric.tokens > 0 ? metric.tokens : undefined;
				const isReview = typeof rec.reviewOf === "string" && rec.reviewOf.trim().length > 0;
				const reviewVerdict = isReview && typeof rec.summary === "string" ? parseReviewVerdict(rec.summary) : undefined;
				parsedRows.push({
					taskId,
					target,
					generation,
					...(typeof rec.title === "string" ? { title: rec.title } : {}),
					text,
					finishedAt,
					reworkCount,
					...(touchedFiles?.length ? { touchedFiles } : {}),
					...(fallbackPaths?.length ? { fallbackPaths } : {}),
					...(durationMs !== undefined ? { durationMs } : {}),
					...(tokens !== undefined ? { tokens } : {}),
					...(isReview ? { isReview: true } : {}),
					...(reviewVerdict ? { reviewVerdict } : {}),
				});
			} catch {
				// Skip corrupt JSONL line.
			}
		}
	}
	parsedRows.sort((a, b) => a.finishedAt - b.finishedAt);
	for (const row of parsedRows) applyCompletionToStore(store, row);
	return store;
}

/** Read the member profile store (falling back to one-time history backfill only when `member-profiles.json` does not exist yet). */
export function readMemberProfiles(
	profilesPath: string,
	historyPaths?: readonly string[],
	options?: { excludeBackfillTaskId?: string; metricsPaths?: readonly string[] },
): MemberProfilesStore {
	let rawText: string;
	try {
		rawText = readFileSync(profilesPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId, options?.metricsPaths);
		}
		return emptyStore();
	}
	const parsed = parseStoreJson(rawText, profilesPath);
	return parsed.ok ? parsed.store : emptyStore();
}

/** Strict read used by write paths: a corrupt or future-version store must fail closed instead of being overwritten. */
function readStoreForMutation(
	profilesPath: string,
	historyPaths?: readonly string[],
	options?: { excludeBackfillTaskId?: string; metricsPaths?: readonly string[] },
): MemberProfilesStore {
	let rawText: string;
	try {
		rawText = readFileSync(profilesPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId, options?.metricsPaths);
		}
		throw new MemberProfilesStoreError(
			"corrupt",
			`Cannot read member profiles ${profilesPath}: ${(error as Error).message}`,
		);
	}
	const parsed = parseStoreJson(rawText, profilesPath);
	if (!parsed.ok) throw new MemberProfilesStoreError(parsed.reason, parsed.message);
	return parsed.store;
}

/** Convenience helper to read member profiles straight from a team state root (used by both foreground and rack subprocess). */
export function readMemberProfilesFromRoot(stewardRoot: string): MemberProfilesStore {
	return readMemberProfiles(
		join(stewardRoot, MEMBER_PROFILES_FILENAME),
		[join(stewardRoot, "logs", "task-history.jsonl"), join(stewardRoot, "task-history.jsonl")],
		{ metricsPaths: [join(stewardRoot, "logs", "metrics.jsonl"), join(stewardRoot, "metrics.jsonl")] },
	);
}

/** Atomically record one completed (`outcome === "done"`) task into `member-profiles.json`. */
export function recordMemberTaskCompletion(
	storage: MemberProfileStoragePaths,
	input: ProfileCompletionInput,
): void {
	if (!input.target.trim() || input.target.trim() === "boss") return;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		// Exclude `input.taskId` from any one-time cold-start history backfill: `appendTaskHistory` runs right before this call,
		// so reading the just-appended row and then applying `input` would otherwise double-count the first completion.
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			excludeBackfillTaskId: input.taskId,
			metricsPaths: storage.metricsPaths,
		});
		applyCompletionToStore(store, input);
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

/**
 * Atomically credit a reviewer with an adopted finding when a superior triggers `rework_task` or `finish_task(cancelled)`
 * on a subject task carrying that reviewer's `changes_required` / `gaps_found` verdict. Idempotent per `reviewTaskId`.
 */
export function recordReviewerFindingAdopted(
	storage: MemberProfileStoragePaths,
	input: { reviewer: string; generation: number; reviewTaskId: string },
): void {
	const reviewer = input.reviewer.trim();
	const reviewTaskId = input.reviewTaskId.trim();
	if (!reviewer || reviewer === "boss" || !reviewTaskId) return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		const key = profileKey(reviewer, generation);
		const existing = store.profiles[key];
		if (!existing) return;
		const stats = existing.reviewStats ?? {
			reviewedCount: Math.max(1, existing.doneCount),
			flaggedCount: 1,
			adoptedCount: 0,
		};
		const seenIds = stats.adoptedReviewIds ?? [];
		if (seenIds.includes(reviewTaskId)) return;
		stats.reviewedCount = Math.max(stats.reviewedCount, stats.flaggedCount, 1);
		stats.flaggedCount = Math.max(stats.flaggedCount, stats.adoptedCount + 1);
		stats.adoptedCount += 1;
		stats.adoptedReviewIds = [...seenIds, reviewTaskId].slice(-MAX_ADOPTED_REVIEW_IDS);
		existing.reviewStats = stats;
		const recent = existing.recentTasks.find((item) => item.taskId === reviewTaskId);
		if (recent) recent.reviewAdopted = true;
		existing.updatedAt = Math.max(existing.updatedAt, Date.now());
		store.profiles[key] = existing;
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

/**
 * Backfill duration/tokens onto a recently recorded completion when metrics settle right after `deliver` auto-close
 * (e.g. a `reviewOf` or explorer task that auto-closed on `deliver` before turn-end usage arrived).
 */
export function enrichMemberTaskMetrics(
	storage: MemberProfileStoragePaths,
	input: { target: string; generation: number; taskId: string; durationMs?: number; tokens?: number },
): void {
	const target = input.target.trim();
	const taskId = input.taskId.trim();
	const cleanDuration =
		typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs > 0
			? Math.round(input.durationMs)
			: undefined;
	const cleanTokens =
		typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens > 0
			? Math.round(input.tokens)
			: undefined;
	if (!target || target === "boss" || !taskId || (cleanDuration === undefined && cleanTokens === undefined)) return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		const key = profileKey(target, generation);
		const existing = store.profiles[key];
		if (!existing) return;
		const recent = existing.recentTasks.find((item) => item.taskId === taskId);
		if (!recent) return;
		let dirty = false;
		if (cleanDuration !== undefined && recent.durationMs === undefined) {
			recent.durationMs = cleanDuration;
			existing.durationSamples = appendBoundedSample(existing.durationSamples, cleanDuration);
			dirty = true;
		}
		if (cleanTokens !== undefined && recent.tokens === undefined) {
			recent.tokens = cleanTokens;
			existing.tokenSamples = appendBoundedSample(existing.tokenSamples, cleanTokens);
			dirty = true;
		}
		if (!dirty) return;
		store.profiles[key] = existing;
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

/**
 * Reset/clear member profiles (`target === "all"` wipes all profiles; otherwise clears every generation of that member name).
 * Leaves `task-history.jsonl` and cost metrics completely intact, and writes the JSON file so backfilled history never resurrects.
 */
export function resetMemberProfiles(
	storage: MemberProfileStoragePaths,
	target: "all" | string,
): { clearedCount: number } {
	return withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		let clearedCount = 0;
		if (target === "all") {
			clearedCount = Object.keys(store.profiles).length;
			store.profiles = {};
		} else {
			const prefix = `${target.trim()}#`;
			for (const key of Object.keys(store.profiles)) {
				if (key.startsWith(prefix)) {
					delete store.profiles[key];
					clearedCount += 1;
				}
			}
		}
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
		return { clearedCount };
	});
}

export interface ProfileSubject {
	name: string;
	codename: string;
	role: string;
	department?: string;
	generation: number;
	temporary?: boolean;
	/** Optional live availability tag (`idle` / `busy` / `waiting` / `offline`). */
	liveStatus?: string;
	/** For sitting managers: aggregated module counts across all on-duty members in this department subtree (names never exposed). */
	deptModules?: Record<string, MemberModuleStat>;
}

export function topModulesList(
	modules: Record<string, MemberModuleStat> | undefined,
	limit = 4,
): Array<{ name: string; count: number; lastAt: number }> {
	if (!modules) return [];
	return Object.entries(modules)
		.filter(([, stat]) => stat.count > 0)
		.sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(([name, stat]) => ({ name, count: stat.count, lastAt: stat.lastAt }));
}

/** Aggregate module stats across a list of `(name, generation)` members in a department subtree. */
export function aggregateDepartmentModules(
	store: MemberProfilesStore,
	members: ReadonlyArray<{ name: string; generation: number }>,
): Record<string, MemberModuleStat> {
	const totals: Record<string, MemberModuleStat> = {};
	for (const m of members) {
		const rec = store.profiles[profileKey(m.name, m.generation)];
		if (!rec) continue;
		for (const [mod, stat] of Object.entries(rec.modules)) {
			const prev = totals[mod];
			totals[mod] = {
				count: (prev?.count ?? 0) + stat.count,
				lastAt: Math.max(prev?.lastAt ?? 0, stat.lastAt),
			};
		}
	}
	return totals;
}

function moduleScore(modules: Record<string, MemberModuleStat> | undefined, queryLower: string): { count: number; lastAt: number } | undefined {
	if (!modules) return undefined;
	let bestCount = 0;
	let bestLastAt = 0;
	for (const [mod, stat] of Object.entries(modules)) {
		const lower = mod.toLowerCase();
		if (lower === queryLower || lower.includes(queryLower)) {
			bestCount += stat.count;
			if (stat.lastAt > bestLastAt) bestLastAt = stat.lastAt;
		}
	}
	return bestCount > 0 ? { count: bestCount, lastAt: bestLastAt } : undefined;
}

export interface FormatProfilesOptions {
	/** Optional module filter (matches member's own modules OR manager's `deptModules`). */
	moduleFilter?: string;
	/** Detailed single-member view (shows more modules and recent tasks). */
	detailed?: boolean;
	/** Language for CLI human output (`en` default for model-facing `get_task`). */
	lang?: "en" | "zh";
}

export function formatMemberProfilesView(
	subjects: readonly ProfileSubject[],
	store: MemberProfilesStore,
	options: FormatProfilesOptions = {},
): string {
	const lang = options.lang ?? "en";
	const detailed = options.detailed === true;
	const modQuery = options.moduleFilter?.trim();
	const modLower = modQuery?.toLowerCase();

	type Row = {
		subject: ProfileSubject;
		profile?: MemberProfileRecord;
		matchScore: number;
		matchLastAt: number;
	};
	const rows: Row[] = [];
	for (const subject of subjects) {
		const profile = store.profiles[profileKey(subject.name, subject.generation)];
		if (modLower) {
			const ownMatch = moduleScore(profile?.modules, modLower);
			const deptMatch = moduleScore(subject.deptModules, modLower);
			if (!ownMatch && !deptMatch) continue;
			rows.push({
				subject,
				profile,
				matchScore: (ownMatch?.count ?? 0) + (deptMatch?.count ?? 0),
				matchLastAt: Math.max(ownMatch?.lastAt ?? 0, deptMatch?.lastAt ?? 0),
			});
		} else {
			rows.push({
				subject,
				profile,
				matchScore: profile?.doneCount ?? 0,
				matchLastAt: profile?.updatedAt ?? 0,
			});
		}
	}

	if (modLower) {
		rows.sort((a, b) => b.matchScore - a.matchScore || b.matchLastAt - a.matchLastAt || a.subject.name.localeCompare(b.subject.name));
	}

	const header = modQuery
		? lang === "zh"
			? `[成员履历 · 模块 "${modQuery}"]`
			: `[MEMBER PROFILES · module "${modQuery}"]`
		: lang === "zh"
			? "[成员履历]"
			: "[MEMBER PROFILES]";

	if (rows.length === 0) {
		const empty = modQuery
			? lang === "zh"
				? `暂无匹配模块 "${modQuery}" 的成员完成记录。`
				: `No member profiles match module "${modQuery}".`
			: lang === "zh"
				? "暂无可查看的成员履历。"
				: "No member profiles available.";
		return `${header}\n${empty}`;
	}

	const blocks: string[] = [header];
	const modLimit = detailed ? 8 : 4;
	const recentLimit = detailed ? 5 : 1;

	for (const { subject, profile } of rows) {
		const nameTag = subject.codename && subject.codename !== subject.name
			? `${subject.name} (${subject.codename})`
			: subject.name;
		const deptTag = subject.department ? ` [dept: ${subject.department}]` : "";
		const tempTag = subject.temporary ? (lang === "zh" ? " · 临时" : " · temp") : "";
		const liveTag = subject.liveStatus ? ` · ${subject.liveStatus}` : "";
		const lines = [`${nameTag} · ${subject.role}${deptTag}${tempTag}${liveTag}`];

		const ownMods = topModulesList(profile?.modules, modLimit);
		const deptMods = subject.role === "manager" ? topModulesList(subject.deptModules, modLimit) : [];
		if (detailed) {
			if (ownMods.length > 0) {
				lines.push(lang === "zh" ? "  熟悉模块:" : "  modules:");
				for (const m of ownMods) {
					lines.push(
						lang === "zh"
							? `    ${m.name.padEnd(14)} ${m.count} 次`
							: `    ${m.name.padEnd(14)} ${m.count} ${m.count === 1 ? "task" : "tasks"}`,
					);
				}
			}
			if (deptMods.length > 0) {
				lines.push(lang === "zh" ? "  部门熟悉模块:" : "  dept modules:");
				for (const m of deptMods) {
					lines.push(
						lang === "zh"
							? `    ${m.name.padEnd(14)} ${m.count} 次`
							: `    ${m.name.padEnd(14)} ${m.count} ${m.count === 1 ? "task" : "tasks"}`,
					);
				}
			}
		} else {
			if (ownMods.length > 0) {
				const label = lang === "zh" ? "熟悉模块" : "modules";
				lines.push(`  ${label}: ${ownMods.map((m) => `${m.name} (${m.count})`).join(", ")}`);
			}
			if (deptMods.length > 0) {
				const label = lang === "zh" ? "部门熟悉模块" : "dept modules";
				lines.push(`  ${label}: ${deptMods.map((m) => `${m.name} (${m.count})`).join(", ")}`);
			}
		}

		if (!profile || profile.doneCount === 0) {
			lines.push(lang === "zh" ? "  暂无已完成任务记录" : "  no completed tasks recorded yet");
		} else {
			const medianDuration = computeMedian(profile.durationSamples);
			const durationN = profile.durationSamples?.length ?? 0;
			const medianTokens = computeMedian(profile.tokenSamples);
			const tokenN = profile.tokenSamples?.length ?? 0;
			const isReviewer = subject.role === "reviewer";

			if (isReviewer) {
				const rs = profile.reviewStats;
				const reviewed = rs?.reviewedCount ?? profile.doneCount;
				const flagged = rs?.flaggedCount ?? 0;
				const adopted = rs?.adoptedCount ?? 0;
				const adoptStr =
					flagged >= MIN_PERCENT_SAMPLE
						? `${adopted}/${flagged} (${Math.round((adopted / flagged) * 100)}%)`
						: flagged > 0
							? `${adopted}/${flagged}`
							: "0";
				if (detailed) {
					lines.push(lang === "zh" ? "  审查质量与效率:" : "  review quality & efficiency:");
					if (lang === "zh") {
						lines.push(`    审查任务: ${reviewed} · 检出问题: ${flagged} · 被采纳: ${adoptStr}`);
					} else {
						lines.push(`    reviewed: ${reviewed} · flagged issues: ${flagged} · adopted: ${adoptStr}`);
					}
					const effParts: string[] = [];
					if (medianDuration !== undefined) {
						effParts.push(
							lang === "zh"
								? `中位审查耗时: ${formatProfileDuration(medianDuration)} (n=${durationN})`
								: `median review time: ${formatProfileDuration(medianDuration)} (n=${durationN})`,
						);
					}
					if (medianTokens !== undefined) {
						effParts.push(
							lang === "zh"
								? `中位 Token: ${formatProfileTokens(medianTokens)} (n=${tokenN})`
								: `median tokens: ${formatProfileTokens(medianTokens)} (n=${tokenN})`,
						);
					}
					if (effParts.length > 0) lines.push(`    ${effParts.join(" · ")}`);
				} else {
					const parts =
						lang === "zh"
							? [`审查: ${reviewed}`, `检出: ${flagged}`, `采纳: ${adoptStr}`]
							: [`reviews: ${reviewed}`, `flagged: ${flagged}`, `adopted: ${adoptStr}`];
					if (medianDuration !== undefined) {
						parts.push(
							lang === "zh"
								? `中位耗时: ${formatProfileDuration(medianDuration)}`
								: `median ${formatProfileDuration(medianDuration)}`,
						);
					}
					if (medianTokens !== undefined) {
						parts.push(
							lang === "zh"
								? `中位 Token: ${formatProfileTokens(medianTokens)}`
								: `median ${formatProfileTokens(medianTokens)} tok`,
						);
					}
					lines.push(`  ${parts.join(" · ")}`);
				}
			} else {
				const checkTotal = profile.checkSampleCount ?? 0;
				const checkPass = profile.firstCheckPassCount ?? 0;
				const checkStr =
					checkTotal >= MIN_PERCENT_SAMPLE
						? `${Math.round((checkPass / checkTotal) * 100)}% (${checkPass}/${checkTotal})`
						: checkTotal > 0
							? `${checkPass}/${checkTotal}`
							: undefined;
				const avgReworks = (profile.reworkCount / profile.doneCount).toFixed(2);
				const firstPassPct = Math.round((profile.firstPassCount / profile.doneCount) * 100);

				if (detailed) {
					lines.push(lang === "zh" ? "  工作质量:" : "  quality:");
					if (profile.doneCount >= MIN_PERCENT_SAMPLE) {
						if (lang === "zh") {
							lines.push(
								`    已完成: ${profile.doneCount} · 首次验收通过率: ${firstPassPct}% (${profile.firstPassCount}/${profile.doneCount}) · 平均返工: ${avgReworks} (${profile.reworkCount} 次)`,
							);
						} else {
							lines.push(
								`    done: ${profile.doneCount} · first-pass: ${firstPassPct}% (${profile.firstPassCount}/${profile.doneCount}) · avg reworks: ${avgReworks} (${profile.reworkCount})`,
							);
						}
					} else if (lang === "zh") {
						lines.push(
							`    已完成: ${profile.doneCount} · 首次验收通过: ${profile.firstPassCount}/${profile.doneCount} · 返工次数: ${profile.reworkCount} (样本量小)`,
						);
					} else {
						lines.push(
							`    done: ${profile.doneCount} · first-pass: ${profile.firstPassCount}/${profile.doneCount} · reworks: ${profile.reworkCount} (small sample)`,
						);
					}
					if (checkStr) {
						lines.push(
							lang === "zh"
								? `    检查首次通过率: ${checkStr}`
								: `    first-check pass: ${checkStr}`,
						);
					}
					if (medianDuration !== undefined || medianTokens !== undefined) {
						lines.push(lang === "zh" ? "  执行效率:" : "  efficiency:");
						const effParts: string[] = [];
						if (medianDuration !== undefined) {
							effParts.push(
								lang === "zh"
									? `中位完成时间: ${formatProfileDuration(medianDuration)} (n=${durationN})`
									: `median duration: ${formatProfileDuration(medianDuration)} (n=${durationN})`,
							);
						}
						if (medianTokens !== undefined) {
							effParts.push(
								lang === "zh"
									? `中位 Token: ${formatProfileTokens(medianTokens)} (n=${tokenN})`
									: `median tokens: ${formatProfileTokens(medianTokens)} (n=${tokenN})`,
							);
						}
						lines.push(`    ${effParts.join(" · ")}`);
					}
				} else {
					const checkSuffix = checkStr
						? lang === "zh"
							? ` · 检查首过: ${checkStr}`
							: ` · check-pass: ${checkStr}`
						: "";
					if (profile.doneCount >= MIN_PERCENT_SAMPLE) {
						if (lang === "zh") {
							lines.push(
								`  已完成: ${profile.doneCount} · 首次验收: ${firstPassPct}% (${profile.firstPassCount}/${profile.doneCount}) · 平均返工: ${avgReworks}${checkSuffix}`,
							);
						} else {
							lines.push(
								`  done: ${profile.doneCount} · first-pass: ${firstPassPct}% (${profile.firstPassCount}/${profile.doneCount}) · avg-reworks: ${avgReworks}${checkSuffix}`,
							);
						}
					} else if (lang === "zh") {
						lines.push(
							`  已完成: ${profile.doneCount} · 首次验收通过: ${profile.firstPassCount} · 返工次数: ${profile.reworkCount}${checkSuffix}`,
						);
					} else {
						lines.push(
							`  done: ${profile.doneCount} · first-pass: ${profile.firstPassCount} · reworks: ${profile.reworkCount}${checkSuffix}`,
						);
					}
					if (medianDuration !== undefined || medianTokens !== undefined) {
						const effParts: string[] = [];
						if (medianDuration !== undefined) {
							effParts.push(
								lang === "zh"
									? `中位耗时 ${formatProfileDuration(medianDuration)}`
									: `median ${formatProfileDuration(medianDuration)}`,
							);
						}
						if (medianTokens !== undefined) {
							effParts.push(
								lang === "zh"
									? `中位 ${formatProfileTokens(medianTokens)} tok`
									: `median ${formatProfileTokens(medianTokens)} tok`,
							);
						}
						const sampleN = Math.max(durationN, tokenN);
						lines.push(
							lang === "zh"
								? `  效率: ${effParts.join(" · ")} (n=${sampleN})`
								: `  efficiency: ${effParts.join(" · ")} (n=${sampleN})`,
						);
					}
				}
			}

			const recents = profile.recentTasks.slice(0, recentLimit);
			if (recents.length === 1 && !detailed) {
				const r = recents[0]!;
				const label = lang === "zh" ? "最近工作" : "recent";
				lines.push(`  ${label}: ${r.title}`);
			} else if (recents.length > 0) {
				lines.push(lang === "zh" ? "  最近工作:" : "  recent:");
				for (const r of recents) {
					const tags: string[] = [];
					if (isReviewer && r.reviewVerdict) {
						if (lang === "zh") {
							const verdictLabel =
								r.reviewVerdict === "accepted"
									? "通过"
									: r.reviewVerdict === "changes_required"
										? "需修改"
										: r.reviewVerdict === "gaps_found"
											? "有缺口"
											: "已审";
							tags.push(verdictLabel);
							if (r.reviewAdopted) tags.push("已采纳");
						} else {
							tags.push(r.reviewVerdict);
							if (r.reviewAdopted) tags.push("adopted");
						}
					} else {
						tags.push(
							r.reworked
								? lang === "zh" ? "返工" : "reworked"
								: lang === "zh" ? "一次过" : "first-pass",
						);
					}
					if (r.durationMs !== undefined) tags.push(formatProfileDuration(r.durationMs));
					if (r.tokens !== undefined) tags.push(`${formatProfileTokens(r.tokens)} tok`);
					const badge = ` [${tags.join(" · ")}]`;
					const modSuffix = r.modules?.length ? ` (${r.modules.join(", ")})` : "";
					lines.push(`    - ${r.taskId}: ${r.title}${badge}${modSuffix}`);
				}
			}
		}
		blocks.push(lines.join("\n"));
	}

	return blocks.join("\n\n");
}
