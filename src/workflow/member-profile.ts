/**
 * Objective per-member capability & completion profiles (`.pi/ordon/teams/<name>/member-profiles.json`).
 *
 * Records only verifiable facts — familiar modules (derived from real modified/reviewed paths), completed task counts,
 * first-pass acceptance counts, cumulative rework counts, and recent completed task titles — with zero subjective scoring.
 *
 * Strip-types safe: loaded directly by Node `--experimental-strip-types` through `src/rack/member-tasks.ts`, so every
 * relative value import keeps its `.ts` suffix and pulls no heavy dependencies.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import { withPathLock } from "../project/lock.ts";
import { isRole } from "../team/types.ts";
import { deriveTaskTitle, resolveTaskContract, writeScopeEntryPath } from "./brief.ts";
import { parseReviewVerdict, type ReviewVerdictStatus } from "./deliverable.ts";
import { clipText, readRegularFileDetailedSync, readRegularFileSync, redactCommandSecrets } from "./report.ts";

export const MEMBER_PROFILES_FILENAME = "member-profiles.json";
export const PROFILE_NOT_FOUND_PREFIX = "Member profile not found: ";
export const PROFILE_DIRECT_CHAIN_PREFIX = "Direct-chain boundary: ";
const MEMBER_PROFILES_LOCK_FILE = "member-profiles.sqlite";
const MAX_STORED_MODULES = 48;
const MAX_STORED_RECENT_TASKS = 10;
const MAX_METRIC_SAMPLES = 30;
const MAX_ADOPTED_REVIEW_IDS = 50;
const MIN_PERCENT_SAMPLE = 3;
const MAX_RECENT_TITLE_CHARS = 64;
const CONTAINER_DIRS = new Set(["src", "test", "tests", "lib", "app", "apps", "packages", "pkg", "modules", "internal", "cmd"]);
const IGNORED_PATH_PREFIXES = [".pi/ordon", ".ordon", "node_modules", ".git"];
const IGNORED_PATH_SEGMENTS = new Set([".pi", ".ordon", "node_modules", ".git"]);
const IGNORED_SUBMODULE_DIRS = new Set(["__tests__", "__mocks__", "__fixtures__"]);
const KNOWN_SINGLE_SEGMENT_MODULES = new Set([
	"docs",
	"scripts",
	"config",
	"src",
	"test",
	"tests",
	"lib",
	"app",
	"apps",
	"packages",
	"pkg",
	"modules",
	"internal",
	"cmd",
]);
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

export interface MemberExplorerStats {
	/** Completed explorer tasks (independent acceptance passes / investigations). */
	independentCount: number;
	/** Concrete P0/P1 findings reported across explorer deliverables. */
	confirmedFindingsCount: number;
	/** First-discovered high-priority (P0/P1) findings on modules not previously flagged by sibling reviewers on the same root task. */
	highPriorityFirstCount: number;
	/** Findings on modules not flagged by sibling reviewers on the same root/parent task. */
	uniqueFindingsCount: number;
	/** Findings corroborated by sibling reviewers on the same root/parent task. */
	crossConfirmedCount: number;
	/** Findings reports carrying objective reproduction / verification evidence. */
	reproVerifiedCount: number;
	/** Total findings reports (denominator for reproduction verification rate). */
	reproTotalCount: number;
	/** Explorer findings converted into a `followUpOf` fix task that settled `done` (deduped by followUpTaskId). */
	adoptedCount: number;
	adoptedFollowUpIds?: string[];
	/** Completed post-task context reset / distillation runs. */
	resetCount: number;
	/** Rolling window of per-reset distillation token costs (up to 30). */
	resetTokenSamples?: number[];
	/** Cumulative tokens consumed by context resets / distillation. */
	resetTokensTotal?: number;
}

export interface MemberManagerStats {
	/** Department subordinate tasks settled `done` internally by this manager without escalating to Boss. */
	deptResolvedCount: number;
	/** Escalations/blockers from this manager's department routed past the manager to Boss. */
	escalatedToBossCount: number;
	/** Internal rework rounds handled by this manager for department reports. */
	deptInternalReworkCount: number;
	/** Rolling window (up to 30) of subordinate task completion durations (ms) in this department. */
	deptDurationSamples?: number[];
	/** Post-merge regressions: follow-up fix tasks opened against already-merged tasks from this department. */
	postMergeRegressionCount: number;
	/** Subordinate dispatches + internal acceptances + internal reworks absorbed instead of Boss. */
	savedBossOpsCount: number;
	/** Bounded list of dedup keys already credited to resolved/regression counts. */
	trackedKeys?: string[];
}

export interface ExplorerFindingsInput {
	independent?: boolean;
	confirmed: number;
	highPriorityFirst: number;
	unique: number;
	crossConfirmed: number;
	reproVerified: boolean;
	hasFindings: boolean;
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
	/** Rolling window (up to 30 most recent) of total tokens consumed (`usage.total`, matching `/ordon cost`, for median calculation). */
	tokenSamples?: number[];
	/** Objective review-specific metrics (populated for `reviewOf` tasks and `reviewer`-role completions). */
	reviewStats?: MemberReviewStats;
	/** Objective explorer-specific metrics (independent acceptance, unique/cross-confirmed findings, adoption, reset cost). */
	explorerStats?: MemberExplorerStats;
	/** Objective manager-specific department leadership metrics (internal resolution, escalations, dept duration, regressions, Boss ops saved). */
	managerStats?: MemberManagerStats;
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
	/** Optional deliverable/summary prose scanned for repo-relative path mentions when `touchedFiles` and `fallbackPaths` are empty. */
	fallbackText?: string;
	/** Objective task execution duration in ms (accumulated active duration from metrics, or phase fallback). */
	durationMs?: number;
	/** Objective total tokens consumed by this task (`usage.total`, consistent with `/ordon cost`). */
	tokens?: number;
	/** Objective first-round programmatic check result (`true` = all passed on first delivery, `false` = failed, `undefined` = no checks). */
	firstCheckPassed?: boolean;
	/** `true` when this task was a formal `reviewOf` task (or reviewer-role review). */
	isReview?: boolean;
	/** Parsed review verdict when `isReview` is true. */
	reviewVerdict?: ReviewVerdictStatus;
	/** Objective explorer findings summary extracted from the explorer deliverable. */
	explorerFindings?: ExplorerFindingsInput;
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

/** Return the top-level parent domain of a 1- or 2-level module label (`workflow/worktree` -> `workflow`). */
export function moduleParentOf(mod: string): string {
	const idx = mod.indexOf("/");
	return idx > 0 ? mod.slice(0, idx) : mod;
}

/**
 * Derive a compact 1- or 2-level module name from a repo-relative path or glob pattern:
 * - `src/team/approval.ts` -> `team`
 * - `src/workflow/worktree/prune.ts` -> `workflow/worktree`
 * - `test/workflow/write-scope.test.ts` -> `workflow`
 * - `packages/core/src/main.ts` -> `core`; `packages/core/src/auth/login.ts` -> `core/auth`
 * - `docs/DESIGN.md` -> `docs`
 *
 * Rejects absolute host paths (`/home/...`, `C:\...`, `~/...`), URLs, `.pi`/`.ordon`/`node_modules`/`.git` paths,
 * and stray single-segment code identifiers (e.g. `gateQueue`) that have neither a slash nor a file extension.
 */
export function extractModuleFromPath(rawPath: string): string | undefined {
	const raw = stripLineLocator(rawPath).replace(/\\/g, "/");
	if (!raw) return undefined;
	if (raw.startsWith("/") || raw.startsWith("~/") || /^[A-Za-z]:\//.test(raw) || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
		return undefined;
	}
	const hadTrailingSlash = raw.endsWith("/");
	let cleaned = raw.replace(/^(?:\.\/)+/, "");
	let end = cleaned.length;
	while (end > 0 && cleaned.charCodeAt(end - 1) === 47) end -= 1;
	cleaned = end === cleaned.length ? cleaned : cleaned.slice(0, end);
	if (!cleaned) return undefined;
	for (const ignored of IGNORED_PATH_PREFIXES) {
		if (cleaned === ignored || cleaned.startsWith(`${ignored}/`)) return undefined;
	}
	const segments = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.length === 0 || segments.includes("..")) return undefined;
	if (segments.some((seg) => IGNORED_PATH_SEGMENTS.has(seg.toLowerCase()))) return undefined;
	const first = segments[0]!;
	if (/[*?[\]]/.test(first)) return undefined;
	if (segments.length === 1) {
		if (/\.md$/i.test(first)) return "docs";
		if (ROOT_CONFIG_RE.test(first)) return "config";
		if (FILE_EXT_RE.test(first)) return "root";
		if (hadTrailingSlash || KNOWN_SINGLE_SEGMENT_MODULES.has(first.toLowerCase())) return first;
		return undefined;
	}
	if (CONTAINER_DIRS.has(first.toLowerCase())) {
		const second = segments[1]!;
		if (/[*?[\]]/.test(second)) return first;
		// `src/index.ts` (file directly inside `src/`) -> `src`; `src/team/` or `src/team/approval.ts` -> `team`.
		if (segments.length === 2 && !hadTrailingSlash && FILE_EXT_RE.test(second)) return first;
		// Promote nested submodule directories to a 2-level label (`src/workflow/worktree/prune.ts` -> `workflow/worktree`),
		// skipping inner container layers like `packages/core/src/...` and test fixture folders.
		let subIdx = 2;
		while (subIdx < segments.length && CONTAINER_DIRS.has(segments[subIdx]!.toLowerCase())) {
			subIdx += 1;
		}
		if (subIdx < segments.length) {
			const sub = segments[subIdx]!;
			const isLast = subIdx === segments.length - 1;
			const isSubDir = !isLast || hadTrailingSlash || !FILE_EXT_RE.test(sub);
			if (isSubDir && !/[*?[\]]/.test(sub) && !sub.startsWith(".") && !IGNORED_SUBMODULE_DIRS.has(sub.toLowerCase())) {
				return `${second}/${sub}`;
			}
		}
		return second;
	}
	return first;
}

/**
 * Score a member's familiarity with `targetModules`:
 * - Exact module match (`workflow/worktree` == `workflow/worktree`) contributes `2 * count`;
 * - Same parent-domain match (`workflow` or `workflow/graph` for `workflow/worktree`) contributes `1 * count`.
 * Each stored module entry is counted at most once so multi-file tasks never double-count parent domains.
 */
export function scoreModuleFamiliarity(
	modules: Record<string, MemberModuleStat> | undefined,
	targetModules: readonly string[],
): number {
	if (!modules || targetModules.length === 0) return 0;
	const exactSet = new Set<string>();
	const parentSet = new Set<string>();
	for (const mod of targetModules) {
		const lower = mod.trim().toLowerCase();
		if (!lower) continue;
		exactSet.add(lower);
		parentSet.add(moduleParentOf(lower));
	}
	if (exactSet.size === 0) return 0;
	let score = 0;
	for (const [mod, stat] of Object.entries(modules)) {
		if (!stat || stat.count <= 0) continue;
		const lower = mod.toLowerCase();
		if (exactSet.has(lower)) {
			score += stat.count * 2;
		} else if (parentSet.has(moduleParentOf(lower))) {
			score += stat.count;
		}
	}
	return score;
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

const TEXT_PATH_CANDIDATE_RE =
	/(?:^|[\s(`"'[，,、；;：:])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+(?:\/)?)(?=$|[\s)`"'\]，,、；;：:#])/g;

/**
 * Extract repo-relative path mentions (e.g. `src/workflow/graph-engine.ts`, `docs/DESIGN.md`, `test/rack/`)
 * from task prompts or review deliverables when structured `touchedFiles` and `brief.files` are absent.
 * Filters out URLs, absolute paths, and prose slashes (`pass/fail`, `read/write`, `A/B`).
 */
export function extractPathMentionsFromText(text: string | undefined): string[] {
	if (!text) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(TEXT_PATH_CANDIDATE_RE)) {
		const raw = match[1];
		if (!raw) continue;
		const idx = (match.index ?? 0) + (match[0].length - raw.length);
		// Skip URL paths (`https://example.com/...`) and absolute filesystem paths (`/home/...`).
		if (idx > 0 && (text[idx - 1] === "/" || (idx >= 2 && text.slice(idx - 2, idx) === "//"))) continue;
		const cleaned = stripLineLocator(raw.replace(/\.+$/, "")).replace(/^\.\//, "");
		const segments = cleaned.split("/").filter((s) => s.length > 0 && s !== ".");
		if (segments.length < 2 || segments.includes("..")) continue;
		if (segments.some((s) => IGNORED_PATH_SEGMENTS.has(s.toLowerCase()))) continue;
		const first = segments[0]!;
		const last = segments[segments.length - 1]!;
		const firstLower = first.toLowerCase();
		const knownRoot = CONTAINER_DIRS.has(firstLower) || firstLower === "docs" || firstLower === "scripts";
		const hasFileExt = FILE_EXT_RE.test(last) && !first.includes(".");
		if (!knownRoot && !hasFileExt) continue;
		const key = cleaned.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(cleaned);
		if (out.length >= 24) break;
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

function sanitizeExplorerStats(raw: unknown): MemberExplorerStats | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const pickInt = (key: string): number =>
		typeof obj[key] === "number" && Number.isFinite(obj[key] as number) && (obj[key] as number) >= 0
			? Math.floor(obj[key] as number)
			: 0;
	const independentCount = pickInt("independentCount");
	const confirmedFindingsCount = pickInt("confirmedFindingsCount");
	const highPriorityFirstCount = Math.min(confirmedFindingsCount, pickInt("highPriorityFirstCount"));
	const uniqueFindingsCount = pickInt("uniqueFindingsCount");
	const crossConfirmedCount = pickInt("crossConfirmedCount");
	const reproTotalCount = pickInt("reproTotalCount");
	const reproVerifiedCount = Math.min(reproTotalCount, pickInt("reproVerifiedCount"));
	const adoptedCount = pickInt("adoptedCount");
	const adoptedFollowUpIds = Array.isArray(obj.adoptedFollowUpIds)
		? obj.adoptedFollowUpIds
				.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				.map((id) => id.trim())
				.slice(-MAX_ADOPTED_REVIEW_IDS)
		: undefined;
	const resetCount = pickInt("resetCount");
	const resetTokenSamples = sanitizeNumberSamples(obj.resetTokenSamples, MAX_METRIC_SAMPLES, false);
	const resetTokensTotal = pickInt("resetTokensTotal");
	if (
		independentCount === 0 &&
		confirmedFindingsCount === 0 &&
		adoptedCount === 0 &&
		resetCount === 0
	) {
		return undefined;
	}
	return {
		independentCount,
		confirmedFindingsCount,
		highPriorityFirstCount,
		uniqueFindingsCount,
		crossConfirmedCount,
		reproVerifiedCount,
		reproTotalCount,
		adoptedCount,
		...(adoptedFollowUpIds?.length ? { adoptedFollowUpIds } : {}),
		resetCount,
		...(resetTokenSamples ? { resetTokenSamples } : {}),
		...(resetTokensTotal > 0 ? { resetTokensTotal } : {}),
	};
}

function sanitizeManagerStats(raw: unknown): MemberManagerStats | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const pickInt = (key: string): number =>
		typeof obj[key] === "number" && Number.isFinite(obj[key] as number) && (obj[key] as number) >= 0
			? Math.floor(obj[key] as number)
			: 0;
	const deptResolvedCount = pickInt("deptResolvedCount");
	const escalatedToBossCount = pickInt("escalatedToBossCount");
	const deptInternalReworkCount = pickInt("deptInternalReworkCount");
	const deptDurationSamples = sanitizeNumberSamples(obj.deptDurationSamples, MAX_METRIC_SAMPLES, false);
	const postMergeRegressionCount = pickInt("postMergeRegressionCount");
	const savedBossOpsCount = pickInt("savedBossOpsCount");
	const trackedKeys = Array.isArray(obj.trackedKeys)
		? obj.trackedKeys
				.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				.map((id) => id.trim())
				.slice(-MAX_ADOPTED_REVIEW_IDS)
		: undefined;
	if (
		deptResolvedCount === 0 &&
		escalatedToBossCount === 0 &&
		deptInternalReworkCount === 0 &&
		postMergeRegressionCount === 0 &&
		savedBossOpsCount === 0
	) {
		return undefined;
	}
	return {
		deptResolvedCount,
		escalatedToBossCount,
		deptInternalReworkCount,
		...(deptDurationSamples ? { deptDurationSamples } : {}),
		postMergeRegressionCount,
		savedBossOpsCount,
		...(trackedKeys?.length ? { trackedKeys } : {}),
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
	const explorerStats = sanitizeExplorerStats(obj.explorerStats);
	const managerStats = sanitizeManagerStats(obj.managerStats);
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
		...(explorerStats ? { explorerStats } : {}),
		...(managerStats ? { managerStats } : {}),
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

/** Compact human-readable token count (`850`, `18.4k`, `1.25M`, `1.00B`, `1.00T`), matching `/ordon cost` `usage.total`. */
export function formatProfileTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens < 1_000) {
		const rounded = Math.round(tokens);
		if (rounded < 1_000) return String(rounded);
	}
	const kTenths = Math.round(tokens / 100);
	if (kTenths < 10_000) return `${(kTenths / 10).toFixed(1)}k`;
	const mHundredths = Math.round(tokens / 10_000);
	if (mHundredths < 100_000) return `${(mHundredths / 100).toFixed(2)}M`;
	const bHundredths = Math.round(tokens / 10_000_000);
	if (bHundredths < 100_000) return `${(bHundredths / 100).toFixed(2)}B`;
	return `${(Math.round(tokens / 10_000_000_000) / 100).toFixed(2)}T`;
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

	if (input.role === "explorer" || input.explorerFindings) {
		const prevExp = existing.explorerStats ?? {
			independentCount: 0,
			confirmedFindingsCount: 0,
			highPriorityFirstCount: 0,
			uniqueFindingsCount: 0,
			crossConfirmedCount: 0,
			reproVerifiedCount: 0,
			reproTotalCount: 0,
			adoptedCount: 0,
			resetCount: 0,
		};
		const ef = input.explorerFindings;
		prevExp.independentCount += ef?.independent === false ? 0 : 1;
		if (ef) {
			prevExp.confirmedFindingsCount += Math.max(0, Math.floor(ef.confirmed));
			prevExp.highPriorityFirstCount += Math.max(0, Math.floor(ef.highPriorityFirst));
			prevExp.uniqueFindingsCount += Math.max(0, Math.floor(ef.unique));
			prevExp.crossConfirmedCount += Math.max(0, Math.floor(ef.crossConfirmed));
			if (ef.hasFindings) {
				prevExp.reproTotalCount += 1;
				if (ef.reproVerified) prevExp.reproVerifiedCount += 1;
			}
		}
		existing.explorerStats = prevExp;
	}

	let modules = extractModulesFromPaths(input.touchedFiles);
	if (modules.length === 0) modules = extractModulesFromPaths(input.fallbackPaths);
	if (modules.length === 0) {
		modules = extractModulesFromPaths(
			extractPathMentionsFromText([input.title, input.text, input.fallbackText].filter(Boolean).join("\n")),
		);
	}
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

interface BackfillMetricRound {
	taskId: string;
	member: string;
	codename: string;
	role: string;
	department: string;
	status: "done" | "unknown" | "failed" | "cancelled";
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost: number;
	worktree: boolean;
	retries: number;
	round?: number;
	rework?: boolean;
	model?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
}

function backfillNum(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function backfillUsage(raw: unknown): BackfillMetricRound["usage"] {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const input = backfillNum(obj.input);
	const output = backfillNum(obj.output);
	const cacheRead = backfillNum(obj.cacheRead);
	const cacheWrite = backfillNum(obj.cacheWrite);
	const total = backfillNum(obj.total) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

function backfillStatus(raw: unknown): BackfillMetricRound["status"] {
	return raw === "done" || raw === "failed" || raw === "cancelled" ? raw : "unknown";
}

function backfillRole(raw: unknown): string {
	return isRole(raw) ? raw : "worker";
}

/** Same round identity as `metricRecordKey` in `metrics.ts`: duplicate legacy/current rows collapse while distinct rework rounds stay separate. */
function backfillRoundKey(r: BackfillMetricRound): string {
	return [
		r.taskId, r.member, r.codename, r.role, r.department, r.status,
		r.startedAt, r.finishedAt, r.durationMs,
		r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.usage.total,
		r.cost, r.retries ? 1 : 0, r.worktree ? 1 : 0,
		r.round ?? 1, r.rework ? 1 : 0,
		r.model ?? "", r.title ?? "", r.parentTaskId ?? "", r.rootTaskId ?? "",
	].join("\0");
}

function readMetricRowsForBackfill(file: string): BackfillMetricRound[] {
	if (!file) return [];
	// Non-blocking read: a FIFO/special file at the metrics path yields no backfill rows instead of hanging.
	const content = readRegularFileSync(file);
	if (content === undefined) return [];
	const rows: BackfillMetricRound[] = [];
	for (const line of content.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const raw = JSON.parse(line) as Record<string, unknown>;
			if (raw.version !== 1 || typeof raw.taskId !== "string" || typeof raw.member !== "string") continue;
			const taskId = raw.taskId.trim();
			const member = raw.member.trim();
			if (!taskId || !member) continue;
			const startedAt = backfillNum(raw.startedAt);
			const finishedAt = Math.max(startedAt, backfillNum(raw.finishedAt));
			const codename = typeof raw.codename === "string" ? raw.codename.trim() : "";
			const title = typeof raw.title === "string" ? redactCommandSecrets(raw.title).trim() : "";
			const parentTaskId = typeof raw.parentTaskId === "string" ? raw.parentTaskId.trim() : "";
			const rootTaskId = typeof raw.rootTaskId === "string" ? raw.rootTaskId.trim() : "";
			const model = typeof raw.model === "string" ? raw.model : "";
			const roundRaw = raw.round;
			rows.push({
				taskId,
				member,
				codename: codename || member,
				role: backfillRole(raw.role),
				department: typeof raw.department === "string" ? raw.department.trim() : "",
				status: backfillStatus(raw.status),
				startedAt,
				finishedAt,
				durationMs: backfillNum(raw.durationMs) || Math.max(0, finishedAt - startedAt),
				usage: backfillUsage(raw.usage),
				cost: backfillNum(raw.cost),
				worktree: raw.worktree === true,
				retries: backfillNum(raw.retries),
				...(typeof roundRaw === "number" && Number.isFinite(roundRaw) && roundRaw >= 1 ? { round: Math.floor(roundRaw) } : {}),
				...(raw.rework === true ? { rework: true } : {}),
				...(model ? { model } : {}),
				...(title ? { title } : {}),
				...(parentTaskId ? { parentTaskId } : {}),
				...(rootTaskId ? { rootTaskId } : {}),
			});
		} catch {
			// Skip corrupt JSONL line.
		}
	}
	return rows;
}

/** Read folded per-task rollup rows (`logs/metrics-rollup.json`) with the same synthetic-row shape `rollupRows` in `metrics.ts` produces. */
function readRollupRowsForBackfill(file: string): BackfillMetricRound[] {
	if (!file) return [];
	// Non-blocking read: a FIFO/special file at the rollup path yields no backfill rows instead of hanging.
	const content = readRegularFileSync(file);
	if (content === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const rollup = parsed as { version?: unknown; tasks?: unknown };
	if (rollup.version !== 1 || !Array.isArray(rollup.tasks)) return [];
	const rows: BackfillMetricRound[] = [];
	for (const item of rollup.tasks) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const raw = item as Record<string, unknown>;
		if (typeof raw.taskId !== "string" || !raw.taskId.trim()) continue;
		const member = typeof raw.member === "string" ? raw.member.trim() : "";
		if (!member) continue;
		const taskId = raw.taskId.trim();
		const startedAt = backfillNum(raw.startedAt);
		const finishedAt = Math.max(startedAt, backfillNum(raw.finishedAt));
		const codename = typeof raw.codename === "string" ? raw.codename.trim() : "";
		const title = typeof raw.title === "string" ? redactCommandSecrets(raw.title).trim() : "";
		const parentTaskId = typeof raw.parentTaskId === "string" ? raw.parentTaskId.trim() : "";
		const rootTaskId = typeof raw.rootTaskId === "string" ? raw.rootTaskId.trim() : "";
		const model = typeof raw.model === "string" ? raw.model : "";
		rows.push({
			taskId,
			member,
			codename: codename || member,
			role: backfillRole(raw.role),
			department: typeof raw.department === "string" ? raw.department.trim() : "",
			status: backfillStatus(raw.status),
			startedAt,
			finishedAt,
			durationMs: backfillNum(raw.durationMs) || Math.max(0, finishedAt - startedAt),
			usage: backfillUsage(raw.usage),
			cost: backfillNum(raw.cost),
			worktree: false,
			retries: backfillNum(raw.retries),
			...(model ? { model } : {}),
			...(title ? { title } : {}),
			...(parentTaskId ? { parentTaskId } : {}),
			...(rootTaskId ? { rootTaskId } : {}),
		});
	}
	return rows;
}

/**
 * Read accumulated per-task `(durationMs, tokens)` for one-time cold-start backfill.
 * Mirrors `readTaskMetrics`/`summarizeTaskMetrics` in `metrics.ts`: folded rollup rows plus legacy/current detail rows,
 * deduplicated by full round identity so the same round present in both files counts once and distinct rework rounds add up.
 */
function readMetricsMapForBackfill(
	metricsPaths: readonly string[] | undefined,
): Map<string, { durationMs: number; tokens: number }> {
	const map = new Map<string, { durationMs: number; tokens: number }>();
	if (!metricsPaths || metricsPaths.length === 0) return map;
	const detailFiles = new Set<string>();
	const rollupFiles = new Set<string>();
	for (const file of metricsPaths) {
		if (!file) continue;
		detailFiles.add(file);
		rollupFiles.add(join(dirname(file), "metrics-rollup.json"));
	}
	const seenRounds = new Set<string>();
	const accumulate = (row: BackfillMetricRound): void => {
		if (row.member === "boss") return;
		const roundKey = backfillRoundKey(row);
		if (seenRounds.has(roundKey)) return;
		seenRounds.add(roundKey);
		if (row.durationMs <= 0 && row.usage.total <= 0) return;
		const compositeKey = `${row.member}\0${row.taskId}`;
		const prev = map.get(compositeKey) ?? { durationMs: 0, tokens: 0 };
		prev.durationMs += row.durationMs;
		prev.tokens += row.usage.total;
		map.set(compositeKey, prev);
	};
	for (const file of rollupFiles) {
		for (const row of readRollupRowsForBackfill(file)) accumulate(row);
	}
	for (const file of detailFiles) {
		for (const row of readMetricRowsForBackfill(file)) accumulate(row);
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
		if (!file) continue;
		// Non-blocking read: a FIFO/special file at a history path is skipped instead of hanging backfill.
		const content = readRegularFileSync(file);
		if (content === undefined) continue;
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
				if (!touchedFiles?.length && (rec.contract !== undefined || text)) {
					const contract = resolveTaskContract({ contract: rec.contract, text });
					const scopePaths = (contract.writeScope ?? [])
						.map(writeScopeEntryPath)
						.filter((p): p is string => Boolean(p));
					const combined = [...scopePaths, ...(contract.files ?? [])];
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
				const rawRole = typeof rec.targetRole === "string" ? rec.targetRole.trim() : "";
				const role =
					isRole(rawRole) && rawRole !== "boss"
						? rawRole
						: rec.independent === true
							? "explorer"
							: undefined;
				const isReview =
					(typeof rec.reviewOf === "string" && rec.reviewOf.trim().length > 0) || role === "reviewer";
				const summaryText = typeof rec.summary === "string" ? rec.summary : undefined;
				const reviewVerdict = isReview && summaryText ? parseReviewVerdict(summaryText) : undefined;
				const explorerFindings =
					role === "explorer" || rec.independent === true
						? extractExplorerFindingsEvidence({
								independent: rec.independent !== false,
								...(summaryText ? { summary: summaryText } : {}),
								modules: extractModulesFromPaths(touchedFiles?.length ? touchedFiles : fallbackPaths),
							})
						: undefined;
				parsedRows.push({
					taskId,
					target,
					generation,
					...(role ? { role } : {}),
					...(typeof rec.title === "string" ? { title: rec.title } : {}),
					text,
					finishedAt,
					reworkCount,
					...(touchedFiles?.length ? { touchedFiles } : {}),
					...(fallbackPaths?.length ? { fallbackPaths } : {}),
					...(summaryText ? { fallbackText: summaryText } : {}),
					...(durationMs !== undefined ? { durationMs } : {}),
					...(tokens !== undefined ? { tokens } : {}),
					...(isReview ? { isReview: true } : {}),
					...(reviewVerdict ? { reviewVerdict } : {}),
					...(explorerFindings ? { explorerFindings } : {}),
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
	// Non-blocking read: a FIFO/special file at the store path reads as an empty store instead of hanging.
	const read = readRegularFileDetailedSync(profilesPath);
	if (!read.ok) {
		if (read.reason === "missing") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId, options?.metricsPaths);
		}
		return emptyStore();
	}
	const parsed = parseStoreJson(read.text, profilesPath);
	return parsed.ok ? parsed.store : emptyStore();
}

/** Strict read used by write paths: a corrupt or future-version store must fail closed instead of being overwritten. */
function readStoreForMutation(
	profilesPath: string,
	historyPaths?: readonly string[],
	options?: { excludeBackfillTaskId?: string; metricsPaths?: readonly string[] },
): MemberProfilesStore {
	// Non-blocking read: a FIFO/special file at the store path fails closed instead of hanging the mutation.
	const read = readRegularFileDetailedSync(profilesPath);
	if (!read.ok) {
		if (read.reason === "missing") {
			return backfillFromHistoryPaths(historyPaths, options?.excludeBackfillTaskId, options?.metricsPaths);
		}
		const detail =
			read.reason === "fifo"
				? "not a regular file"
				: read.reason === "not-regular"
					? read.detail
					: (read.error as Error).message;
		throw new MemberProfilesStoreError("corrupt", `Cannot read member profiles ${profilesPath}: ${detail}`);
	}
	const parsed = parseStoreJson(read.text, profilesPath);
	if (!parsed.ok) throw new MemberProfilesStoreError(parsed.reason, parsed.message);
	return parsed.store;
}

/** Convenience helper to read member profiles straight from a team state root (used by both foreground and rack subprocess). */
export function readMemberProfilesFromRoot(ordonRoot: string): MemberProfilesStore {
	return readMemberProfiles(
		join(ordonRoot, MEMBER_PROFILES_FILENAME),
		[join(ordonRoot, "logs", "task-history.jsonl"), join(ordonRoot, "task-history.jsonl")],
		{ metricsPaths: [join(ordonRoot, "logs", "metrics.jsonl"), join(ordonRoot, "metrics.jsonl")] },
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
		const nextAdopted = stats.adoptedCount + 1;
		const nextFlagged = Math.max(stats.flaggedCount, nextAdopted);
		stats.reviewedCount = Math.max(stats.reviewedCount, nextFlagged, 1);
		stats.flaggedCount = nextFlagged;
		stats.adoptedCount = nextAdopted;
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

const HIGH_PRIORITY_FINDING_LINE_RE =
	/^\s*(?:[-*•]+|\d+[.)]|#{1,4})\s*(?:\*{0,2}\[?\s*)?(?:P0|P1|blocking|critical|high)\b/i;
const REPRO_EVIDENCE_RE =
	/\b(?:repro(?:duced|duction)?|vitest|pytest|jest|passed|failed|exit\s+code|assert(?:ion)?|command|ran\s+`|[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+)\b/i;

/**
 * Pure, deterministic extractor of objective explorer finding metrics from a deliverable body/fields
 * plus optional sibling reviewer flagged modules on the same root/parent task.
 */
export function extractExplorerFindingsEvidence(input: {
	independent?: boolean;
	summary?: string;
	risks?: string;
	verification?: string;
	body?: string;
	modules?: readonly string[];
	siblingFlaggedModules?: ReadonlySet<string>;
}): ExplorerFindingsInput {
	const verdict = parseReviewVerdict(input.summary?.trim() ? input.summary : input.body);
	let highPriorityCount = 0;
	const seenLines = new Set<string>();
	for (const source of [input.body, input.risks, input.summary]) {
		if (!source) continue;
		for (const line of source.split(/\r?\n/)) {
			const normalized = line.trim().replace(/\s+/g, " ").toLowerCase();
			if (!normalized || seenLines.has(normalized)) continue;
			seenLines.add(normalized);
			if (HIGH_PRIORITY_FINDING_LINE_RE.test(line)) {
				highPriorityCount += 1;
				if (highPriorityCount >= 20) break;
			}
		}
		if (highPriorityCount >= 20) break;
	}
	const confirmed =
		highPriorityCount > 0 ? highPriorityCount : isFlaggedVerdict(verdict) ? 1 : 0;
	const hasFindings = confirmed > 0;
	let unique = 0;
	let crossConfirmed = 0;
	if (confirmed > 0) {
		const mods = [...new Set((input.modules ?? []).filter(Boolean))];
		const sibling = input.siblingFlaggedModules;
		if (sibling && sibling.size > 0 && mods.length > 0) {
			const overlappingMods = mods.filter((m) => sibling.has(m)).length;
			const uniqueMods = mods.length - overlappingMods;
			if (overlappingMods === 0) {
				unique = confirmed;
			} else if (uniqueMods === 0) {
				crossConfirmed = confirmed;
			} else {
				crossConfirmed = Math.max(1, Math.min(confirmed - 1, Math.round((confirmed * overlappingMods) / mods.length)));
				unique = confirmed - crossConfirmed;
			}
		} else {
			unique = confirmed;
		}
	}
	const highPriorityFirst = highPriorityCount > 0 ? Math.min(unique, highPriorityCount) : 0;
	const verifyText = [input.verification, input.risks, input.body].filter(Boolean).join("\n");
	const reproVerified = hasFindings && REPRO_EVIDENCE_RE.test(verifyText);
	return {
		independent: input.independent !== false,
		confirmed,
		highPriorityFirst,
		unique,
		crossConfirmed,
		reproVerified,
		hasFindings,
	};
}

/** Atomically record an explorer post-task context reset / distillation cost. */
export function recordExplorerResetCost(
	storage: MemberProfileStoragePaths,
	input: { member: string; generation: number; tokens?: number; chars?: number; at?: number },
): void {
	const member = input.member.trim();
	if (!member || member === "boss") return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	const estimatedFromChars =
		typeof input.chars === "number" && Number.isFinite(input.chars) && input.chars > 0
			? Math.max(1, Math.round(input.chars / 4))
			: 0;
	const tokens =
		typeof input.tokens === "number" && Number.isFinite(input.tokens) && input.tokens > 0
			? Math.round(input.tokens)
			: estimatedFromChars;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		const key = profileKey(member, generation);
		const existing = store.profiles[key] ?? {
			name: member,
			generation,
			doneCount: 0,
			firstPassCount: 0,
			reworkCount: 0,
			modules: {},
			recentTasks: [],
			updatedAt: 0,
		};
		const stats = existing.explorerStats ?? {
			independentCount: 0,
			confirmedFindingsCount: 0,
			highPriorityFirstCount: 0,
			uniqueFindingsCount: 0,
			crossConfirmedCount: 0,
			reproVerifiedCount: 0,
			reproTotalCount: 0,
			adoptedCount: 0,
			resetCount: 0,
		};
		stats.resetCount += 1;
		if (tokens > 0) {
			stats.resetTokensTotal = (stats.resetTokensTotal ?? 0) + tokens;
			const nextSamples = appendBoundedSample(stats.resetTokenSamples, tokens);
			if (nextSamples) stats.resetTokenSamples = nextSamples;
		}
		existing.explorerStats = stats;
		existing.updatedAt = Math.max(existing.updatedAt, input.at ?? Date.now());
		store.profiles[key] = existing;
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

/** Atomically credit an explorer with an adopted finding when a `followUpOf` fix task settles `done` (idempotent per followUpTaskId). */
export function recordExplorerFindingAdopted(
	storage: MemberProfileStoragePaths,
	input: { explorer: string; generation: number; followUpTaskId: string; at?: number },
): void {
	const explorer = input.explorer.trim();
	const followUpTaskId = input.followUpTaskId.trim();
	if (!explorer || explorer === "boss" || !followUpTaskId) return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		const key = profileKey(explorer, generation);
		const existing = store.profiles[key];
		if (!existing) return;
		const stats = existing.explorerStats ?? {
			independentCount: Math.max(1, existing.doneCount),
			confirmedFindingsCount: 1,
			highPriorityFirstCount: 0,
			uniqueFindingsCount: 1,
			crossConfirmedCount: 0,
			reproVerifiedCount: 0,
			reproTotalCount: 0,
			adoptedCount: 0,
			resetCount: 0,
		};
		const seen = stats.adoptedFollowUpIds ?? [];
		if (seen.includes(followUpTaskId)) return;
		stats.adoptedCount += 1;
		stats.confirmedFindingsCount = Math.max(stats.confirmedFindingsCount, stats.adoptedCount);
		stats.adoptedFollowUpIds = [...seen, followUpTaskId].slice(-MAX_ADOPTED_REVIEW_IDS);
		existing.explorerStats = stats;
		existing.updatedAt = Math.max(existing.updatedAt, input.at ?? Date.now());
		store.profiles[key] = existing;
		mkdirSync(dirname(storage.profilesPath), { recursive: true });
		const body = `${JSON.stringify(store, null, 2)}\n`;
		replaceFileAtomic(`${storage.profilesPath}.${process.pid}.tmp`, storage.profilesPath, (tmpPath) => {
			writeFileSync(tmpPath, body, "utf8");
		});
	});
}

export type ManagerDepartmentOutcomeKind =
	| "dispatch"
	| "resolved"
	| "rework"
	| "escalated_to_boss"
	| "post_merge_regression";

/** Atomically record an objective department leadership event onto a sitting manager's profile. */
export function recordManagerDepartmentOutcome(
	storage: MemberProfileStoragePaths,
	input: {
		manager: string;
		generation: number;
		kind: ManagerDepartmentOutcomeKind;
		taskId?: string;
		durationMs?: number;
		at?: number;
	},
): void {
	const manager = input.manager.trim();
	if (!manager || manager === "boss") return;
	const generation = Number.isFinite(input.generation) && input.generation >= 1 ? Math.floor(input.generation) : 1;
	withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		const key = profileKey(manager, generation);
		const existing = store.profiles[key] ?? {
			name: manager,
			generation,
			doneCount: 0,
			firstPassCount: 0,
			reworkCount: 0,
			modules: {},
			recentTasks: [],
			updatedAt: 0,
		};
		const stats = existing.managerStats ?? {
			deptResolvedCount: 0,
			escalatedToBossCount: 0,
			deptInternalReworkCount: 0,
			postMergeRegressionCount: 0,
			savedBossOpsCount: 0,
		};
		const dedupKey =
			input.taskId && (input.kind === "resolved" || input.kind === "post_merge_regression")
				? `${input.kind}:${input.taskId.trim()}`
				: undefined;
		const tracked = stats.trackedKeys ?? [];
		if (dedupKey && tracked.includes(dedupKey)) return;

		switch (input.kind) {
			case "dispatch":
				stats.savedBossOpsCount += 1;
				break;
			case "resolved": {
				stats.deptResolvedCount += 1;
				stats.savedBossOpsCount += 1;
				const nextDur = appendBoundedSample(stats.deptDurationSamples, input.durationMs);
				if (nextDur) stats.deptDurationSamples = nextDur;
				break;
			}
			case "rework":
				stats.deptInternalReworkCount += 1;
				stats.savedBossOpsCount += 1;
				break;
			case "escalated_to_boss":
				stats.escalatedToBossCount += 1;
				break;
			case "post_merge_regression":
				stats.postMergeRegressionCount += 1;
				break;
		}
		if (dedupKey) {
			stats.trackedKeys = [...tracked, dedupKey].slice(-MAX_ADOPTED_REVIEW_IDS);
		}
		existing.managerStats = stats;
		existing.updatedAt = Math.max(existing.updatedAt, input.at ?? Date.now());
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
 * Reset/clear member profiles (`target === "all"` wipes all profiles unless `options.onlyMember` is set; otherwise clears every
 * generation of that member name). `options.onlyMember` keeps a member literally named `all`/`ALL` from wiping the whole store
 * when the CLI quoted that name.
 * Leaves `task-history.jsonl` and cost metrics completely intact, and writes the JSON file so backfilled history never resurrects.
 */
export function resetMemberProfiles(
	storage: MemberProfileStoragePaths,
	target: "all" | string,
	options: { onlyMember?: boolean } = {},
): { clearedCount: number } {
	return withPathLock({ locks: storage.lockDir }, MEMBER_PROFILES_LOCK_FILE, () => {
		const store = readStoreForMutation(storage.profilesPath, storage.historyPaths, {
			metricsPaths: storage.metricsPaths,
		});
		let clearedCount = 0;
		if (target === "all" && options.onlyMember !== true) {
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

export interface MemberSessionContextTelemetry {
	/** Latest active-branch context token count from the most recent assistant message usage (0 when empty). */
	contextTokens: number;
	/** Active model context window (tokens) when known. */
	contextWindow?: number;
	/** Number of native `compaction` entries on the active root branch. */
	compactions: number;
	/** Number of task dispatches / user prompt turns on the active root branch. */
	tasksInSession: number;
}

const SESSION_TASK_PROMPT_RE = /(?:^|\n)(?:\[from [^\]]+\]\s*\n)?(?:New task|Rework task)\s+t-[A-Za-z0-9_-]+|\[rework from\b/i;

function extractPlainMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
	}
	return parts.join("\n");
}

function assistantUsageTotalTokens(usage: unknown): number | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const u = usage as Record<string, unknown>;
	const total = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0
		? Math.round(u.totalTokens)
		: typeof u.total === "number" && Number.isFinite(u.total) && u.total > 0
			? Math.round(u.total)
			: undefined;
	if (total !== undefined) return total;
	const input = typeof u.input === "number" && Number.isFinite(u.input) && u.input > 0 ? u.input : 0;
	const output = typeof u.output === "number" && Number.isFinite(u.output) && u.output > 0 ? u.output : 0;
	const cacheRead = typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) && u.cacheRead > 0 ? u.cacheRead : 0;
	const cacheWrite = typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) && u.cacheWrite > 0 ? u.cacheWrite : 0;
	const sum = Math.round(input + output + cacheRead + cacheWrite);
	return sum > 0 ? sum : undefined;
}

/**
 * Pure, strip-types-safe inspector for a member's live session context telemetry on its active root branch
 * (walking from the latest leaf back to the latest `parentId: null` root without truncating at `compaction`
 * so `compactions` reflects all compactions on the current session branch).
 */
export function inspectMemberSessionContext(
	sessionPath: string | undefined,
	options?: { contextWindow?: number },
): MemberSessionContextTelemetry | undefined {
	if (!sessionPath) return undefined;
	// Non-blocking read: a FIFO/special file at the session path reads as no telemetry instead of hanging.
	const raw = readRegularFileSync(sessionPath);
	if (raw === undefined) return undefined;
	const nonHeaders: Record<string, unknown>[] = [];
	const byId = new Map<string, Record<string, unknown>>();
	let leaf: Record<string, unknown> | undefined;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const rec = parsed as Record<string, unknown>;
			if (rec.type === "session") continue;
			nonHeaders.push(rec);
			if (typeof rec.id === "string" && rec.id) {
				byId.set(rec.id, rec);
				leaf = rec;
			}
		} catch {
			// Skip half-written or corrupt JSONL lines.
		}
	}
	if (nonHeaders.length === 0) return undefined;

	let activeRootBranch: Record<string, unknown>[];
	if (leaf && byId.size > 0) {
		const reversed: Record<string, unknown>[] = [];
		const visited = new Set<string>();
		let current: Record<string, unknown> | undefined = leaf;
		while (current) {
			const id = typeof current.id === "string" ? current.id : "";
			if (id) {
				if (visited.has(id)) break;
				visited.add(id);
			}
			reversed.push(current);
			const parentId: string = typeof current.parentId === "string" ? current.parentId : "";
			current = parentId ? byId.get(parentId) : undefined;
		}
		activeRootBranch = reversed.reverse();
	} else {
		activeRootBranch = nonHeaders;
	}

	let compactions = 0;
	let taskPromptCount = 0;
	let userMessageCount = 0;
	let contextTokens = 0;
	for (const rec of activeRootBranch) {
		if (rec.type === "compaction") {
			compactions += 1;
			continue;
		}
		if (rec.type !== "message") continue;
		const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : undefined;
		if (!msg) continue;
		if (msg.role === "user") {
			userMessageCount += 1;
			const text = extractPlainMessageText(msg.content);
			if (SESSION_TASK_PROMPT_RE.test(text)) {
				taskPromptCount += 1;
			}
		} else if (msg.role === "assistant") {
			const tok = assistantUsageTotalTokens(msg.usage);
			if (tok !== undefined) contextTokens = tok;
		}
	}

	const contextWindow =
		typeof options?.contextWindow === "number" && Number.isFinite(options.contextWindow) && options.contextWindow > 0
			? Math.floor(options.contextWindow)
			: undefined;
	return {
		contextTokens,
		...(contextWindow !== undefined ? { contextWindow } : {}),
		compactions,
		tasksInSession: taskPromptCount > 0 ? taskPromptCount : userMessageCount,
	};
}

/**
 * Pure advisory context nudge evaluated at dispatch time when `contextMode` was omitted or `"continue"`.
 * Never auto-clears context; only returns a concise 1-2 line suggestion when the target has high context
 * usage or many accumulated session tasks and the incoming task touches unrelated module(s).
 */
export function evaluateDispatchContextHint(input: {
	target: string;
	role: string;
	explicitContextMode?: string;
	sessionContext?: MemberSessionContextTelemetry;
	recentModules?: readonly string[];
	incomingModules?: readonly string[];
}): string | undefined {
	if (input.role === "explorer") return undefined;
	if (input.explicitContextMode === "fresh" || input.explicitContextMode === "distilled") return undefined;
	const sc = input.sessionContext;
	if (!sc) return undefined;
	const ratio = sc.contextWindow && sc.contextWindow > 0 ? sc.contextTokens / sc.contextWindow : undefined;
	const highContext = ratio !== undefined && ratio >= 0.7;
	const longSession = sc.tasksInSession >= 6 || sc.compactions >= 2;
	if (!highContext && !longSession) return undefined;

	const recent = [...new Set((input.recentModules ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean))];
	const incoming = [...new Set((input.incomingModules ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean))];
	if (recent.length === 0 || incoming.length === 0) return undefined;
	if (incoming.some((m) => recent.some((r) => m === r || m.startsWith(`${r}/`) || r.startsWith(`${m}/`)))) {
		return undefined;
	}

	const statsParts: string[] = [];
	if (sc.tasksInSession > 0) statsParts.push(`${sc.tasksInSession} tasks in session`);
	if (ratio !== undefined) {
		statsParts.push(`context usage ${Math.round(ratio * 100)}% (${formatProfileTokens(sc.contextTokens)}/${formatProfileTokens(sc.contextWindow!)})`);
	} else if (sc.contextTokens > 0) {
		statsParts.push(`context ${formatProfileTokens(sc.contextTokens)} tok`);
	}
	if (sc.compactions > 0) statsParts.push(`${sc.compactions} compaction${sc.compactions === 1 ? "" : "s"}`);
	return `${input.target} has ${statsParts.join(", ")} (recent: ${recent.slice(0, 2).join(", ")}; incoming: ${incoming.slice(0, 2).join(", ")}). Consider assigning an idle teammate or launching a separate workflow if this task is unrelated.`;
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
	/** Optional live session context telemetry read from the member's active session branch. */
	sessionContext?: MemberSessionContextTelemetry;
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

export interface AggregatedModuleGroup {
	/** Display label (`workflow` when grouped, or exact `workflow/worktree` when only one submodule exists under `workflow`). */
	name: string;
	count: number;
	lastAt: number;
	/** Top child submodule breakdowns (only populated when multiple entries share the same parent domain). */
	children: Array<{ name: string; count: number; lastAt: number }>;
	/** Number of omitted child submodules beyond the child display cap. */
	omittedChildren: number;
}

/**
 * Group 2-level submodule stats under their top-level parent domain so managers see a clean, high-signal overview
 * even when a member touches many files across nested directories.
 * - Single entry under a parent keeps its exact label (`team (2)`, `workflow/worktree (3)`).
 * - Multiple entries sharing a parent roll up into `workflow (10: worktree×4, tasks×3, graph×2, +1)`.
 */
export function aggregateModulesForDisplay(
	modules: Record<string, MemberModuleStat> | undefined,
	limit = 4,
	childLimit = 3,
): { groups: AggregatedModuleGroup[]; omittedGroups: number } {
	if (!modules) return { groups: [], omittedGroups: 0 };
	type Bucket = {
		parent: string;
		totalCount: number;
		lastAt: number;
		exactEntries: Array<{ full: string; child?: string; count: number; lastAt: number }>;
	};
	const buckets = new Map<string, Bucket>();
	for (const [mod, stat] of Object.entries(modules)) {
		if (!stat || stat.count <= 0) continue;
		const slash = mod.indexOf("/");
		const parent = slash > 0 ? mod.slice(0, slash) : mod;
		const child = slash > 0 ? mod.slice(slash + 1) : undefined;
		const key = parent.toLowerCase();
		const bucket = buckets.get(key) ?? { parent, totalCount: 0, lastAt: 0, exactEntries: [] };
		bucket.totalCount += stat.count;
		if (stat.lastAt > bucket.lastAt) bucket.lastAt = stat.lastAt;
		bucket.exactEntries.push({ full: mod, child, count: stat.count, lastAt: stat.lastAt });
		buckets.set(key, bucket);
	}

	const allGroups: AggregatedModuleGroup[] = [];
	for (const bucket of buckets.values()) {
		if (bucket.exactEntries.length === 1) {
			const only = bucket.exactEntries[0]!;
			allGroups.push({
				name: only.full,
				count: only.count,
				lastAt: only.lastAt,
				children: [],
				omittedChildren: 0,
			});
			continue;
		}
		const children = bucket.exactEntries
			.filter((entry): entry is { full: string; child: string; count: number; lastAt: number } => Boolean(entry.child))
			.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt || a.child.localeCompare(b.child));
		const shownChildren = children.slice(0, childLimit).map((c) => ({ name: c.child, count: c.count, lastAt: c.lastAt }));
		allGroups.push({
			name: bucket.parent,
			count: bucket.totalCount,
			lastAt: bucket.lastAt,
			children: shownChildren,
			omittedChildren: Math.max(0, children.length - shownChildren.length),
		});
	}

	allGroups.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt || a.name.localeCompare(b.name));
	const shown = allGroups.slice(0, limit);
	return { groups: shown, omittedGroups: Math.max(0, allGroups.length - shown.length) };
}

function formatAggregatedModuleCompact(group: AggregatedModuleGroup): string {
	if (group.children.length === 0) return `${group.name} (${group.count})`;
	const childParts = group.children.map((c) => `${c.name}×${c.count}`);
	if (group.omittedChildren > 0) childParts.push(`+${group.omittedChildren}`);
	return `${group.name} (${group.count}: ${childParts.join(", ")})`;
}

function moduleScore(modules: Record<string, MemberModuleStat> | undefined, queryLower: string): { count: number; lastAt: number } | undefined {
	if (!modules) return undefined;
	let bestCount = 0;
	let bestLastAt = 0;
	for (const [mod, stat] of Object.entries(modules)) {
		const lower = mod.toLowerCase();
		if (lower === queryLower || lower.startsWith(`${queryLower}/`) || lower.includes(queryLower)) {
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

		const childLimit = detailed ? 5 : 3;
		const ownMods = aggregateModulesForDisplay(profile?.modules, modLimit, childLimit);
		const deptMods =
			subject.role === "manager"
				? aggregateModulesForDisplay(subject.deptModules, modLimit, childLimit)
				: { groups: [], omittedGroups: 0 };
		if (detailed) {
			if (ownMods.groups.length > 0) {
				lines.push(lang === "zh" ? "  熟悉模块:" : "  modules:");
				for (const m of ownMods.groups) {
					const suffix =
						m.children.length > 0
							? ` (${m.children.map((c) => `${c.name}×${c.count}`).join(", ")}${m.omittedChildren > 0 ? `, +${m.omittedChildren}` : ""})`
							: "";
					lines.push(
						lang === "zh"
							? `    ${m.name.padEnd(14)} ${m.count} 次${suffix}`
							: `    ${m.name.padEnd(14)} ${m.count} ${m.count === 1 ? "task" : "tasks"}${suffix}`,
					);
				}
				if (ownMods.omittedGroups > 0) {
					lines.push(lang === "zh" ? `    ...+${ownMods.omittedGroups} 个其他模块` : `    ...+${ownMods.omittedGroups} more`);
				}
			}
			if (deptMods.groups.length > 0) {
				lines.push(lang === "zh" ? "  部门熟悉模块:" : "  dept modules:");
				for (const m of deptMods.groups) {
					const suffix =
						m.children.length > 0
							? ` (${m.children.map((c) => `${c.name}×${c.count}`).join(", ")}${m.omittedChildren > 0 ? `, +${m.omittedChildren}` : ""})`
							: "";
					lines.push(
						lang === "zh"
							? `    ${m.name.padEnd(14)} ${m.count} 次${suffix}`
							: `    ${m.name.padEnd(14)} ${m.count} ${m.count === 1 ? "task" : "tasks"}${suffix}`,
					);
				}
				if (deptMods.omittedGroups > 0) {
					lines.push(lang === "zh" ? `    ...+${deptMods.omittedGroups} 个其他模块` : `    ...+${deptMods.omittedGroups} more`);
				}
			}
		} else {
			if (ownMods.groups.length > 0) {
				const label = lang === "zh" ? "熟悉模块" : "modules";
				const items = ownMods.groups.map(formatAggregatedModuleCompact);
				if (ownMods.omittedGroups > 0) items.push(lang === "zh" ? `+${ownMods.omittedGroups} 个` : `+${ownMods.omittedGroups} more`);
				lines.push(`  ${label}: ${items.join(", ")}`);
			}
			if (deptMods.groups.length > 0) {
				const label = lang === "zh" ? "部门熟悉模块" : "dept modules";
				const items = deptMods.groups.map(formatAggregatedModuleCompact);
				if (deptMods.omittedGroups > 0) items.push(lang === "zh" ? `+${deptMods.omittedGroups} 个` : `+${deptMods.omittedGroups} more`);
				lines.push(`  ${label}: ${items.join(", ")}`);
			}
		}

		const hasRoleStats = Boolean(
			profile && (profile.doneCount > 0 || profile.reviewStats || profile.explorerStats || profile.managerStats),
		);
		if (!hasRoleStats || !profile) {
			lines.push(lang === "zh" ? "  暂无已完成任务记录" : "  no completed tasks recorded yet");
		} else {
			const medianDuration = computeMedian(profile.durationSamples);
			const durationN = profile.durationSamples?.length ?? 0;
			const medianTokens = computeMedian(profile.tokenSamples);
			const tokenN = profile.tokenSamples?.length ?? 0;
			const isReviewer = subject.role === "reviewer";
			const isExplorer = subject.role === "explorer";
			const isManager = subject.role === "manager";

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
			} else if (isExplorer) {
				const es = profile.explorerStats;
				const runs = es?.independentCount ?? profile.doneCount;
				const confirmed = es?.confirmedFindingsCount ?? 0;
				const unique = es?.uniqueFindingsCount ?? 0;
				const cross = es?.crossConfirmedCount ?? 0;
				const firstHp = es?.highPriorityFirstCount ?? 0;
				const adopted = es?.adoptedCount ?? 0;
				const reproTotal = es?.reproTotalCount ?? 0;
				const reproOk = es?.reproVerifiedCount ?? 0;
				const resetCount = es?.resetCount ?? 0;
				const resetMed = computeMedian(es?.resetTokenSamples);
				const resetTotal = es?.resetTokensTotal ?? 0;
				const overlapDenom = unique + cross;
				const overlapStr =
					overlapDenom >= MIN_PERCENT_SAMPLE
						? ` (${Math.round((cross / overlapDenom) * 100)}% overlap)`
						: "";
				const adoptStr =
					confirmed >= MIN_PERCENT_SAMPLE
						? `${adopted}/${confirmed} (${Math.round((adopted / confirmed) * 100)}%)`
						: confirmed > 0
							? `${adopted}/${confirmed}`
							: `${adopted}`;
				const reproStr =
					reproTotal >= MIN_PERCENT_SAMPLE
						? `${reproOk}/${reproTotal} (${Math.round((reproOk / reproTotal) * 100)}%)`
						: reproTotal > 0
							? `${reproOk}/${reproTotal}`
							: undefined;

				if (detailed) {
					lines.push(lang === "zh" ? "  独立探索与发现:" : "  independent exploration & findings:");
					if (lang === "zh") {
						lines.push(
							`    独立验收: ${runs} · 确认发现: ${confirmed} · 首次高优: ${firstHp} · 独立发现: ${unique} · 交叉确认: ${cross}${overlapStr}`,
						);
						const subParts = [`修复采纳: ${adoptStr}`];
						if (reproStr) subParts.push(`复现验证: ${reproStr}`);
						lines.push(`    ${subParts.join(" · ")}`);
					} else {
						lines.push(
							`    independent runs: ${runs} · confirmed findings: ${confirmed} · first P0/P1: ${firstHp} · unique: ${unique} · cross-confirmed: ${cross}${overlapStr}`,
						);
						const subParts = [`adopted: ${adoptStr}`];
						if (reproStr) subParts.push(`repro verified: ${reproStr}`);
						lines.push(`    ${subParts.join(" · ")}`);
					}
					const costParts: string[] = [];
					if (medianDuration !== undefined) {
						costParts.push(
							lang === "zh"
								? `中位耗时: ${formatProfileDuration(medianDuration)} (n=${durationN})`
								: `median duration: ${formatProfileDuration(medianDuration)} (n=${durationN})`,
						);
					}
					if (medianTokens !== undefined) {
						costParts.push(
							lang === "zh"
								? `中位 Token: ${formatProfileTokens(medianTokens)} (n=${tokenN})`
								: `median tokens: ${formatProfileTokens(medianTokens)} (n=${tokenN})`,
						);
					}
					if (resetCount > 0) {
						const resetDetail =
							resetMed !== undefined
								? `${formatProfileTokens(resetMed)} tok/reset (${formatProfileTokens(resetTotal)} total, ${resetCount}x)`
								: `${resetCount}x`;
						costParts.push(lang === "zh" ? `上下文重置成本: ${resetDetail}` : `reset cost: ${resetDetail}`);
					}
					if (costParts.length > 0) lines.push(`    ${costParts.join(" · ")}`);
				} else {
					const parts =
						lang === "zh"
							? [
									`独立验收: ${runs}`,
									`发现: ${confirmed} (独立 ${unique} / 交叉 ${cross})`,
									`采纳: ${adoptStr}`,
								]
							: [
									`independent: ${runs}`,
									`findings: ${confirmed} (unique ${unique} / cross ${cross})`,
									`adopted: ${adoptStr}`,
								];
					if (firstHp > 0) {
						parts.push(lang === "zh" ? `首现高优: ${firstHp}` : `first P0/P1: ${firstHp}`);
					}
					if (reproStr) {
						parts.push(lang === "zh" ? `复现: ${reproStr}` : `repro: ${reproStr}`);
					}
					if (resetCount > 0) {
						parts.push(
							lang === "zh"
								? `重置: ${resetCount}次${resetMed ? ` (~${formatProfileTokens(resetMed)} tok)` : ""}`
								: `resets: ${resetCount}${resetMed ? ` (~${formatProfileTokens(resetMed)} tok)` : ""}`,
						);
					}
					lines.push(`  ${parts.join(" · ")}`);
				}
			} else {
				if (isManager && profile.managerStats) {
					const ms = profile.managerStats;
					const totalHandled = ms.deptResolvedCount + ms.escalatedToBossCount;
					const resolveStr =
						totalHandled >= MIN_PERCENT_SAMPLE
							? `${ms.deptResolvedCount}/${totalHandled} (${Math.round((ms.deptResolvedCount / totalHandled) * 100)}%)`
							: totalHandled > 0
								? `${ms.deptResolvedCount}/${totalHandled}`
								: "0";
					const deptMedDur = computeMedian(ms.deptDurationSamples);
					const deptDurN = ms.deptDurationSamples?.length ?? 0;
					if (detailed) {
						lines.push(lang === "zh" ? "  部门管理成效:" : "  department leadership:");
						if (lang === "zh") {
							lines.push(
								`    内部解决: ${resolveStr} · 上报 Boss: ${ms.escalatedToBossCount} · 内部返工: ${ms.deptInternalReworkCount} · 合入后回归: ${ms.postMergeRegressionCount}`,
							);
							const mgmtEff = [`节省上级调度: ${ms.savedBossOpsCount} 次`];
							if (deptMedDur !== undefined) {
								mgmtEff.push(`部门任务中位耗时: ${formatProfileDuration(deptMedDur)} (n=${deptDurN})`);
							}
							lines.push(`    ${mgmtEff.join(" · ")}`);
						} else {
							lines.push(
								`    internal resolution: ${resolveStr} · escalated to boss: ${ms.escalatedToBossCount} · internal reworks: ${ms.deptInternalReworkCount} · post-merge regressions: ${ms.postMergeRegressionCount}`,
							);
							const mgmtEff = [`boss ops saved: ${ms.savedBossOpsCount}`];
							if (deptMedDur !== undefined) {
								mgmtEff.push(`dept median duration: ${formatProfileDuration(deptMedDur)} (n=${deptDurN})`);
							}
							lines.push(`    ${mgmtEff.join(" · ")}`);
						}
					} else {
						const parts =
							lang === "zh"
								? [
										`部门内解决: ${resolveStr}`,
										`上报 Boss: ${ms.escalatedToBossCount}`,
										`内返工: ${ms.deptInternalReworkCount}`,
										`回归: ${ms.postMergeRegressionCount}`,
										`省上级调度: ${ms.savedBossOpsCount}`,
									]
								: [
										`dept resolved: ${resolveStr}`,
										`escalated: ${ms.escalatedToBossCount}`,
										`dept reworks: ${ms.deptInternalReworkCount}`,
										`regressions: ${ms.postMergeRegressionCount}`,
										`boss ops saved: ${ms.savedBossOpsCount}`,
									];
						if (deptMedDur !== undefined) {
							parts.push(
								lang === "zh"
									? `部门中位耗时 ${formatProfileDuration(deptMedDur)}`
									: `dept median ${formatProfileDuration(deptMedDur)}`,
							);
						}
						lines.push(`  ${parts.join(" · ")}`);
					}
				}
				if (profile.doneCount > 0) {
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

		const sc = subject.sessionContext;
		if (sc && (sc.contextTokens > 0 || sc.compactions > 0 || sc.tasksInSession > 0)) {
			const lastMod = profile?.recentTasks[0]?.modules?.[0];
			const usageStr =
				sc.contextWindow && sc.contextWindow > 0
					? `${formatProfileTokens(sc.contextTokens)} / ${formatProfileTokens(sc.contextWindow)} (${Math.round((sc.contextTokens / sc.contextWindow) * 100)}%)`
					: `${formatProfileTokens(sc.contextTokens)} tok`;
			if (detailed) {
				lines.push(lang === "zh" ? "  会话上下文:" : "  session context:");
				if (lang === "zh") {
					const parts = [
						`已用上下文: ${usageStr}`,
						`压缩次数: ${sc.compactions}`,
						`本会话任务: ${sc.tasksInSession}`,
					];
					if (lastMod) parts.push(`最近模块: ${lastMod}`);
					lines.push(`    ${parts.join(" · ")}`);
				} else {
					const parts = [
						`context used: ${usageStr}`,
						`compactions: ${sc.compactions}`,
						`tasks in session: ${sc.tasksInSession}`,
					];
					if (lastMod) parts.push(`last module: ${lastMod}`);
					lines.push(`    ${parts.join(" · ")}`);
				}
			} else {
				const compactUsage =
					sc.contextWindow && sc.contextWindow > 0
						? `${formatProfileTokens(sc.contextTokens)}/${formatProfileTokens(sc.contextWindow)} (${Math.round((sc.contextTokens / sc.contextWindow) * 100)}%)`
						: `${formatProfileTokens(sc.contextTokens)} tok`;
				const parts =
					lang === "zh"
						? [`上下文: ${compactUsage}`, `压缩: ${sc.compactions}`, `本会话任务: ${sc.tasksInSession}`]
						: [`context: ${compactUsage}`, `compactions: ${sc.compactions}`, `tasks in session: ${sc.tasksInSession}`];
				if (lastMod) parts.push(lang === "zh" ? `最近模块: ${lastMod}` : `last module: ${lastMod}`);
				lines.push(`  ${parts.join(" · ")}`);
			}
		}
		blocks.push(lines.join("\n"));
	}

	return blocks.join("\n\n");
}
