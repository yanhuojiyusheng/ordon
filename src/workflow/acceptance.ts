/**
 * Pure configurable acceptance pipeline types, normalization, review-exemption policy evaluation,
 * and `[ACCEPT]` / `[ACCEPT BLOCKED]` summary card formatting.
 *
 * Zero non-`node:*` runtime dependencies so both host modules and strip-types rack modules
 * can safely import types and helpers from here.
 */

import type { DeliverableDecisionBrief } from "./deliverable.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";

export const ACCEPTANCE_REVIEW_MODES = ["required", "optional", "none", "auto"] as const;
export type AcceptanceReviewMode = (typeof ACCEPTANCE_REVIEW_MODES)[number];

export const ACCEPTANCE_INTEGRATION_MODES = ["never", "on-overlap", "always"] as const;
export type AcceptanceIntegrationMode = (typeof ACCEPTANCE_INTEGRATION_MODES)[number];

export const ACCEPTANCE_AUTO_REWORK_TRIGGERS = ["check_failed", "changes_required", "gaps_found"] as const;
export type AcceptanceAutoReworkTrigger = (typeof ACCEPTANCE_AUTO_REWORK_TRIGGERS)[number];

export const MAX_AUTO_REWORK_ROUNDS = 5;
export const DEFAULT_AUTO_REWORK_MAX_ROUNDS = 2;
export const DEFAULT_AUTO_REWORK_TRIGGERS: readonly AcceptanceAutoReworkTrigger[] = [
	"check_failed",
	"changes_required",
];

export interface TaskAcceptanceAutoReworkSpec {
	/** Maximum automated rework rounds before escalating to the superior (`0` = disabled; `1..5`). */
	maxRounds: number;
	/** Failure/verdict conditions eligible for automatic rework (default `["check_failed", "changes_required"]`). */
	on?: AcceptanceAutoReworkTrigger[];
}

export interface TaskAcceptanceSpec {
	/** Verification shell commands run automatically in the frozen worktree after `deliver` (max 8; never `git push`). */
	checks?: string[];
	/**
	 * Review gate for this task:
	 * - `"required"`: always require independent review (ignores project exempt rules);
	 * - `"auto"`: apply project `config.acceptance` exempt rules (docs-only / small-edit / exemptGlobs);
	 * - `"optional"`: run any configured `checks` without auto-dispatching a reviewer;
	 * - `"none"`: explicitly skip independent review.
	 */
	review?: AcceptanceReviewMode;
	/** Optional pinned reviewer member name or codename (defaults to auto-picking the best idle reviewer in scope). */
	reviewer?: string;
	/**
	 * Pre-merge integration verification policy when the target base branch has moved ahead of this task's worktree:
	 * - `"on-overlap"` (default when `checks` are configured on an isolated worktree): run `checks` on an ephemeral
	 *   trial-merged candidate worktree only when upstream commits overlap this task's files or modules;
	 * - `"always"`: run candidate integration checks whenever the base branch advanced;
	 * - `"never"`: report `[Integration Drift]` without running candidate trial-merge checks.
	 */
	integration?: AcceptanceIntegrationMode;
	/**
	 * Automatic rework policy when post-delivery checks or formal review fail with an actionable issue:
	 * - omitted: uses project `config.acceptance.defaultAutoReworkMaxRounds` (default `2`) and `["check_failed", "changes_required"]`;
	 * - `false` or `{ maxRounds: 0 }`: disable automatic rework and escalate immediately to the superior;
	 * - `{ maxRounds: 1..5, on?: ("check_failed" | "changes_required" | "gaps_found")[] }`: override defaults.
	 */
	autoRework?: false | TaskAcceptanceAutoReworkSpec;
}

export interface AcceptancePolicyConfig {
	/** Default review gate when a task omits `acceptance.review` (default `"optional"` for backward compatibility). */
	defaultReview: AcceptanceReviewMode;
	/** When effective review mode is `"auto"`, exempt pure-documentation diffs (`*.md`, `docs/**`, `README*`, etc.). */
	exemptDocsOnly: boolean;
	/** When effective review mode is `"auto"`, exempt small diffs with `added + deleted <= exemptMaxLines` and `files <= exemptMaxFiles` (`0` = disabled). */
	exemptMaxLines: number;
	/** Maximum touched file count eligible for small-change exemption (`0` = disabled). */
	exemptMaxFiles: number;
	/** Optional additional repo-relative glob patterns whose exclusive edits are exempt under `"auto"`. */
	exemptGlobs?: string[];
	/** Default max automated rework rounds for tasks in the acceptance pipeline (`0` = off, `1..5`, default `2`). */
	defaultAutoReworkMaxRounds?: number;
}

export interface AcceptanceCheckSummaryEntry {
	name: string;
	status: string;
}

export interface AcceptanceCheckResult {
	command: string;
	ok: boolean;
	exitCode?: number | null;
	durationMs: number;
	summary?: AcceptanceCheckSummaryEntry[];
	errorSnippet?: string;
	logPath?: string;
	/** `true` when this check was satisfied by reusing a verified pass with the exact same live worktree content fingerprint. */
	cached?: boolean;
	/** Origin of the reused verification pass (`worker`, `reviewer`, `host`, or `bg`). */
	cachedFrom?: "worker" | "reviewer" | "host" | "bg";
	/** Epoch ms when the reused verification pass originally succeeded. */
	cachedAt?: number;
}

export type AcceptanceRunStage = "verifying" | "waiting_reviewer" | "reviewing" | "ready" | "blocked";

export interface TaskAcceptanceState {
	/** Deliverable version (`v1`, `v2`, ...) that this acceptance run evaluated. */
	forVersion: number;
	stage: AcceptanceRunStage;
	/** Deterministic SHA-256 fingerprint of the frozen worktree diff + untracked content captured at deliver time. */
	contentFingerprint?: string;
	/** Target base branch HEAD SHA captured at deliver time (used for live Drift computation). */
	baseHeadSha?: string;
	/** Target base branch name (e.g. `"master"` or `"steward/dept-eng"`). */
	baseBranch?: string;
	checks: AcceptanceCheckResult[];
	/** Effective review decision after evaluating task spec + project policy + exempt rules. */
	reviewDecision: "required" | "exempt" | "skipped" | "optional";
	/** Human-readable exemption reason when `reviewDecision === "exempt"` (e.g. `"docs-only"`). */
	exemptReason?: string;
	/** Auto-dispatched linked `reviewOf` taskId (when `stage === "reviewing"` or completed). */
	reviewTaskId?: string;
	/** Reviewer member name assigned or who approved. */
	reviewer?: string;
	/** Non-empty failure/escalation reason when `stage === "blocked"`. */
	blockReason?: string;
	/** Outcome of pre-merge trial-merge integration verification against the latest base HEAD. */
	integrationStatus?: "not_needed" | "passed" | "conflict" | "failed";
	/** Base HEAD SHA that the integration candidate verified against. */
	integrationBaseSha?: string;
	/** Results of `checks` run on the ephemeral trial-merged candidate worktree. */
	integrationChecks?: AcceptanceCheckResult[];
	/** Conflicting file paths reported if the trial merge failed with a merge conflict. */
	integrationConflictFiles?: string[];
	/** Automated rework rounds completed so far for this task. */
	autoReworkCount?: number;
	/** Explicit per-version reservation marker persisted before the asynchronous `rework_task` lands (crash recovery). Cleared by `rework_task` or the next deliverable version. */
	pendingAutoRework?: {
		trigger: AcceptanceAutoReworkTrigger;
		round: number;
	};
	/** Why automatic rework stopped or was skipped and escalated to the superior. */
	autoReworkEscalationReason?: string;
	startedAt: number;
	updatedAt: number;
}

export interface IntegrationDriftReport {
	/** Compact one-line summary for `Drift` row (e.g. `"none"`, `"+4 commits on master (1 overlapping file)"`). */
	summary: string;
	baseBranch?: string;
	baseMergeBaseSha?: string;
	currentBaseSha?: string;
	/** Commits the target base branch advanced ahead of the worktree's true merge-base. */
	aheadCommits: number;
	diverged: boolean;
	worktreeModifiedAfterDeliver: boolean;
	/** Files modified both on `mergeBase..currentBase` and by this task (touched files + writeScope). */
	overlappingFiles: string[];
	/** Files modified on `mergeBase..currentBase` in the same directory/module as this task's files (excluding `overlappingFiles`). */
	relatedModuleFiles: string[];
	/** Potentially affected symbols extracted from upstream diff hunk headers & changed declarations. */
	affectedSymbols: string[];
	/** Human-readable verification status lines (e.g. `"Worker checks passed on old base"`). */
	verificationNotes: string[];
}

export const MAX_ACCEPTANCE_CHECKS = 8;
export const MAX_ACCEPTANCE_EXEMPT_GLOBS = 16;

const REVIEW_MODE_SET = new Set<string>(ACCEPTANCE_REVIEW_MODES);
const INTEGRATION_MODE_SET = new Set<string>(ACCEPTANCE_INTEGRATION_MODES);
const AUTO_REWORK_TRIGGER_SET = new Set<string>(ACCEPTANCE_AUTO_REWORK_TRIGGERS);
const INTEGRATION_STATUS_SET = new Set<string>(["not_needed", "passed", "conflict", "failed"]);
const RUN_STAGE_SET = new Set<string>(["verifying", "waiting_reviewer", "reviewing", "ready", "blocked"]);

export function isAcceptanceReviewMode(value: unknown): value is AcceptanceReviewMode {
	return typeof value === "string" && REVIEW_MODE_SET.has(value);
}

export function isAcceptanceIntegrationMode(value: unknown): value is AcceptanceIntegrationMode {
	return typeof value === "string" && INTEGRATION_MODE_SET.has(value);
}

export function isAcceptanceAutoReworkTrigger(value: unknown): value is AcceptanceAutoReworkTrigger {
	return typeof value === "string" && AUTO_REWORK_TRIGGER_SET.has(value);
}

/** Strict normalization used at tool / `create_task` entry points (throws descriptive errors on malformed input). */
export function normalizeTaskAcceptanceStrict(raw: unknown): TaskAcceptanceSpec | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("acceptance must be an object with optional checks, review, and reviewer fields.");
	}
	const obj = raw as Record<string, unknown>;
	let checks: string[] | undefined;
	if (obj.checks !== undefined) {
		if (!Array.isArray(obj.checks)) {
			throw new Error("acceptance.checks must be an array of non-empty command strings.");
		}
		if (obj.checks.length > MAX_ACCEPTANCE_CHECKS) {
			throw new Error(`acceptance.checks cannot exceed ${MAX_ACCEPTANCE_CHECKS} commands.`);
		}
		const cleaned: string[] = [];
		const seen = new Set<string>();
		for (const [idx, cmd] of obj.checks.entries()) {
			if (typeof cmd !== "string" || !cmd.trim()) {
				throw new Error(`acceptance.checks[${idx}] must be a non-empty command string.`);
			}
			const trimmed = cmd.trim();
			if (containsGitPushCommand(trimmed)) {
				throw new Error(`Refused: acceptance.checks[${idx}] cannot run git push.`);
			}
			if (seen.has(trimmed)) continue;
			seen.add(trimmed);
			cleaned.push(trimmed);
		}
		if (cleaned.length > 0) checks = cleaned;
	}

	let review: AcceptanceReviewMode | undefined;
	if (obj.review !== undefined) {
		if (!isAcceptanceReviewMode(obj.review)) {
			throw new Error(
				`acceptance.review must be one of ${ACCEPTANCE_REVIEW_MODES.join(" | ")} (got ${JSON.stringify(obj.review)}).`,
			);
		}
		review = obj.review;
	}

	let reviewer: string | undefined;
	if (obj.reviewer !== undefined) {
		if (typeof obj.reviewer !== "string" || !obj.reviewer.trim()) {
			throw new Error("acceptance.reviewer must be a non-empty member name or codename.");
		}
		reviewer = obj.reviewer.trim();
	}

	let integration: AcceptanceIntegrationMode | undefined;
	if (obj.integration !== undefined) {
		if (!isAcceptanceIntegrationMode(obj.integration)) {
			throw new Error(
				`acceptance.integration must be one of ${ACCEPTANCE_INTEGRATION_MODES.join(" | ")} (got ${JSON.stringify(obj.integration)}).`,
			);
		}
		integration = obj.integration;
	}

	let autoRework: false | TaskAcceptanceAutoReworkSpec | undefined;
	if (obj.autoRework !== undefined) {
		if (obj.autoRework === false) {
			autoRework = false;
		} else if (typeof obj.autoRework === "object" && obj.autoRework !== null && !Array.isArray(obj.autoRework)) {
			const ar = obj.autoRework as Record<string, unknown>;
			if (
				typeof ar.maxRounds !== "number" ||
				!Number.isFinite(ar.maxRounds) ||
				!Number.isInteger(ar.maxRounds) ||
				ar.maxRounds < 0 ||
				ar.maxRounds > MAX_AUTO_REWORK_ROUNDS
			) {
				throw new Error(`acceptance.autoRework.maxRounds must be an integer between 0 and ${MAX_AUTO_REWORK_ROUNDS}.`);
			}
			let on: AcceptanceAutoReworkTrigger[] | undefined;
			if (ar.on !== undefined) {
				if (!Array.isArray(ar.on)) {
					throw new Error(
						`acceptance.autoRework.on must be an array of ${ACCEPTANCE_AUTO_REWORK_TRIGGERS.join(" | ")}.`,
					);
				}
				const cleanedOn: AcceptanceAutoReworkTrigger[] = [];
				for (const item of ar.on) {
					if (!isAcceptanceAutoReworkTrigger(item)) {
						throw new Error(
							`acceptance.autoRework.on entries must be one of ${ACCEPTANCE_AUTO_REWORK_TRIGGERS.join(" | ")} (got ${JSON.stringify(item)}).`,
						);
					}
					if (!cleanedOn.includes(item)) cleanedOn.push(item);
				}
				if (cleanedOn.length > 0) on = cleanedOn;
			}
			autoRework = ar.maxRounds === 0 ? false : { maxRounds: ar.maxRounds, ...(on?.length ? { on } : {}) };
		} else {
			throw new Error("acceptance.autoRework must be false or an object { maxRounds, on? }.");
		}
	}

	if (reviewer && review === "none") {
		throw new Error('acceptance cannot set both reviewer and review: "none".');
	}
	if (!checks?.length && !review && !reviewer && !integration && autoRework === undefined) return undefined;
	return {
		...(checks?.length ? { checks } : {}),
		...(review ? { review } : reviewer ? { review: "required" } : {}),
		...(reviewer ? { reviewer } : {}),
		...(integration ? { integration } : {}),
		...(autoRework !== undefined ? { autoRework } : {}),
	};
}

/** Lenient normalization used when reading persisted `tasks.json`. */
export function normalizeTaskAcceptanceLenient(raw: unknown): TaskAcceptanceSpec | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const checks = Array.isArray(obj.checks)
		? [
				...new Set(
					obj.checks
						.filter((c): c is string => typeof c === "string" && c.trim().length > 0 && !containsGitPushCommand(c))
						.map((c) => c.trim()),
				),
			].slice(0, MAX_ACCEPTANCE_CHECKS)
		: undefined;
	const review = isAcceptanceReviewMode(obj.review) ? obj.review : undefined;
	const reviewer = typeof obj.reviewer === "string" && obj.reviewer.trim() ? obj.reviewer.trim() : undefined;
	const integration = isAcceptanceIntegrationMode(obj.integration) ? obj.integration : undefined;
	let autoRework: false | TaskAcceptanceAutoReworkSpec | undefined;
	if (obj.autoRework === false) {
		autoRework = false;
	} else if (typeof obj.autoRework === "object" && obj.autoRework !== null && !Array.isArray(obj.autoRework)) {
		const ar = obj.autoRework as Record<string, unknown>;
		if (typeof ar.maxRounds === "number" && Number.isFinite(ar.maxRounds) && ar.maxRounds >= 0) {
			const clamped = Math.min(MAX_AUTO_REWORK_ROUNDS, Math.floor(ar.maxRounds));
			if (clamped === 0) {
				autoRework = false;
			} else {
				const on = Array.isArray(ar.on)
					? [...new Set(ar.on.filter(isAcceptanceAutoReworkTrigger))]
					: undefined;
				autoRework = { maxRounds: clamped, ...(on?.length ? { on } : {}) };
			}
		}
	}
	if (!checks?.length && !review && !reviewer && !integration && autoRework === undefined) return undefined;
	return {
		...(checks?.length ? { checks } : {}),
		...(review ? { review } : {}),
		...(reviewer ? { reviewer } : {}),
		...(integration ? { integration } : {}),
		...(autoRework !== undefined ? { autoRework } : {}),
	};
}

function normalizeCheckResultsLenient(raw: unknown): AcceptanceCheckResult[] {
	const checks: AcceptanceCheckResult[] = [];
	if (!Array.isArray(raw)) return checks;
	for (const entry of raw) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const e = entry as Record<string, unknown>;
		if (typeof e.command !== "string" || !e.command.trim() || typeof e.ok !== "boolean") continue;
		const summary = Array.isArray(e.summary)
			? e.summary.filter(
					(s): s is AcceptanceCheckSummaryEntry =>
						typeof s === "object" &&
						s !== null &&
						typeof (s as Record<string, unknown>).name === "string" &&
						typeof (s as Record<string, unknown>).status === "string",
				)
			: undefined;
		checks.push({
			command: e.command.trim(),
			ok: e.ok,
			...(typeof e.exitCode === "number" || e.exitCode === null ? { exitCode: e.exitCode } : {}),
			durationMs: typeof e.durationMs === "number" && Number.isFinite(e.durationMs) && e.durationMs >= 0 ? e.durationMs : 0,
			...(summary?.length ? { summary } : {}),
			...(typeof e.errorSnippet === "string" && e.errorSnippet.trim() ? { errorSnippet: e.errorSnippet.trim() } : {}),
			...(typeof e.logPath === "string" && e.logPath.trim() ? { logPath: e.logPath.trim() } : {}),
			...(e.cached === true ? { cached: true } : {}),
			...(e.cachedFrom === "worker" || e.cachedFrom === "reviewer" || e.cachedFrom === "host" || e.cachedFrom === "bg"
				? { cachedFrom: e.cachedFrom }
				: {}),
			...(typeof e.cachedAt === "number" && Number.isFinite(e.cachedAt) && e.cachedAt > 0
				? { cachedAt: Math.floor(e.cachedAt) }
				: {}),
		});
	}
	return checks;
}

export function normalizeAcceptanceStateLenient(raw: unknown): TaskAcceptanceState | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.forVersion !== "number" || !Number.isFinite(obj.forVersion) || obj.forVersion < 1) return undefined;
	if (typeof obj.stage !== "string" || !RUN_STAGE_SET.has(obj.stage)) return undefined;
	const reviewDecision =
		obj.reviewDecision === "required" ||
		obj.reviewDecision === "exempt" ||
		obj.reviewDecision === "skipped" ||
		obj.reviewDecision === "optional"
			? obj.reviewDecision
			: "optional";
	const checks = normalizeCheckResultsLenient(obj.checks);
	const integrationChecks = normalizeCheckResultsLenient(obj.integrationChecks);
	const integrationStatus =
		typeof obj.integrationStatus === "string" && INTEGRATION_STATUS_SET.has(obj.integrationStatus)
			? (obj.integrationStatus as TaskAcceptanceState["integrationStatus"])
			: undefined;
	const integrationConflictFiles = Array.isArray(obj.integrationConflictFiles)
		? obj.integrationConflictFiles
				.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
				.map((f) => f.trim())
		: undefined;
	const pendingAutoReworkRaw =
		typeof obj.pendingAutoRework === "object" && obj.pendingAutoRework !== null && !Array.isArray(obj.pendingAutoRework)
			? (obj.pendingAutoRework as Record<string, unknown>)
			: undefined;
	const pendingAutoReworkRound =
		typeof pendingAutoReworkRaw?.round === "number" &&
		Number.isFinite(pendingAutoReworkRaw.round) &&
		pendingAutoReworkRaw.round > 0
			? Math.floor(pendingAutoReworkRaw.round)
			: undefined;
	const pendingAutoRework =
		pendingAutoReworkRaw && isAcceptanceAutoReworkTrigger(pendingAutoReworkRaw.trigger) && pendingAutoReworkRound !== undefined
			? { trigger: pendingAutoReworkRaw.trigger, round: pendingAutoReworkRound }
			: undefined;
	return {
		forVersion: Math.floor(obj.forVersion),
		stage: obj.stage as AcceptanceRunStage,
		...(typeof obj.contentFingerprint === "string" && obj.contentFingerprint.trim()
			? { contentFingerprint: obj.contentFingerprint.trim() }
			: {}),
		...(typeof obj.baseHeadSha === "string" && obj.baseHeadSha.trim() ? { baseHeadSha: obj.baseHeadSha.trim() } : {}),
		...(typeof obj.baseBranch === "string" && obj.baseBranch.trim() ? { baseBranch: obj.baseBranch.trim() } : {}),
		checks,
		reviewDecision,
		...(typeof obj.exemptReason === "string" && obj.exemptReason.trim() ? { exemptReason: obj.exemptReason.trim() } : {}),
		...(typeof obj.reviewTaskId === "string" && obj.reviewTaskId.trim() ? { reviewTaskId: obj.reviewTaskId.trim() } : {}),
		...(typeof obj.reviewer === "string" && obj.reviewer.trim() ? { reviewer: obj.reviewer.trim() } : {}),
		...(typeof obj.blockReason === "string" && obj.blockReason.trim() ? { blockReason: obj.blockReason.trim() } : {}),
		...(integrationStatus ? { integrationStatus } : {}),
		...(typeof obj.integrationBaseSha === "string" && obj.integrationBaseSha.trim()
			? { integrationBaseSha: obj.integrationBaseSha.trim() }
			: {}),
		...(integrationChecks.length > 0 ? { integrationChecks } : {}),
		...(integrationConflictFiles?.length ? { integrationConflictFiles } : {}),
		...(typeof obj.autoReworkCount === "number" && Number.isFinite(obj.autoReworkCount) && obj.autoReworkCount > 0
			? { autoReworkCount: Math.floor(obj.autoReworkCount) }
			: {}),
		...(pendingAutoRework ? { pendingAutoRework } : {}),
		...(typeof obj.autoReworkEscalationReason === "string" && obj.autoReworkEscalationReason.trim()
			? { autoReworkEscalationReason: obj.autoReworkEscalationReason.trim() }
			: {}),
		startedAt: typeof obj.startedAt === "number" && Number.isFinite(obj.startedAt) ? obj.startedAt : 0,
		updatedAt: typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
	};
}

function normalizeRepoRelPath(raw: string): string {
	return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
	const norm = normalizeRepoRelPath(pattern);
	let regex = "^";
	for (let i = 0; i < norm.length; i += 1) {
		const ch = norm[i]!;
		if (ch === "*") {
			if (norm[i + 1] === "*") {
				if (norm[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 2;
				} else {
					regex += ".*";
					i += 1;
				}
			} else {
				regex += "[^/]*";
			}
		} else if (ch === "?") {
			regex += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
	}
	regex += "$";
	return new RegExp(regex, "i");
}

// Genuine documentation only: doc extensions are accepted anywhere, and the well-known doc basenames
// only match at repo root when extensionless or using a doc extension (already covered by `DOC_EXT_RE`).
// Files under `docs/` are exempt only for doc/media assets: executable, script, and config extensions
// (e.g. `.sh`, `.ts`, `.json`) are never treated as documentation even inside `docs/`.
const DOC_EXT_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const DOC_FILE_RE = new RegExp(
	`${DOC_EXT_RE.source}|^(?:README|CHANGELOG|HISTORY|CONTRIBUTING|LICENSE|NOTICE|AGENTS)$`,
	"i",
);
const DOC_DIR_RE = /^docs\//i;
const DOC_DIR_ASSET_RE = /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|svg|ico|bmp|avif|pdf)$/i;

export function isDocPath(filePath: string): boolean {
	const norm = normalizeRepoRelPath(filePath);
	if (!norm) return false;
	if (DOC_DIR_RE.test(norm)) return DOC_DIR_ASSET_RE.test(norm);
	return DOC_FILE_RE.test(norm);
}

/**
 * Evaluate whether a delivered change is exempt from automatic independent review under `review: "auto"`.
 */
export function evaluateReviewExemption(
	touchedFiles: readonly string[] | undefined,
	diffStat: { files: number; added: number; deleted: number; binary?: number } | undefined,
	policy: AcceptancePolicyConfig,
): { exempt: boolean; reason?: string } {
	const files = (touchedFiles ?? []).map(normalizeRepoRelPath).filter(Boolean);
	if (files.length === 0 && diffStat && diffStat.files === 0 && diffStat.added === 0 && diffStat.deleted === 0 && !diffStat.binary) {
		return { exempt: true, reason: "no repository changes" };
	}

	if (policy.exemptDocsOnly && files.length > 0 && files.every(isDocPath)) {
		return { exempt: true, reason: "docs-only" };
	}

	if (policy.exemptGlobs && policy.exemptGlobs.length > 0 && files.length > 0) {
		const matchers = policy.exemptGlobs.map(globToRegExp);
		if (files.every((f) => matchers.some((re) => re.test(f)))) {
			return { exempt: true, reason: "matches exemptGlobs" };
		}
	}

	if (
		policy.exemptMaxLines > 0 &&
		policy.exemptMaxFiles > 0 &&
		diffStat &&
		!diffStat.binary &&
		diffStat.files > 0 &&
		diffStat.files <= policy.exemptMaxFiles
	) {
		const totalLines = diffStat.added + diffStat.deleted;
		if (totalLines <= policy.exemptMaxLines) {
			return {
				exempt: true,
				reason: `small edit (${totalLines} line${totalLines === 1 ? "" : "s"}, ${diffStat.files} file${diffStat.files === 1 ? "" : "s"})`,
			};
		}
	}

	return { exempt: false };
}

/** Resolve effective review mode for a task given its explicit `acceptance` spec and project `AcceptancePolicyConfig`. */
export function resolveEffectiveReviewMode(
	spec: TaskAcceptanceSpec | undefined,
	policy: AcceptancePolicyConfig,
): AcceptanceReviewMode {
	if (spec?.review) return spec.review;
	if (spec?.reviewer) return "required";
	return policy.defaultReview;
}

/** True when a delivered task should enter the automated acceptance pipeline instead of emitting a bare deliver receipt. */
export function shouldRunAcceptancePipeline(
	spec: TaskAcceptanceSpec | undefined,
	policy: AcceptancePolicyConfig,
	options: { hasWorktree: boolean; isAutoCloseTask: boolean; isManagerTask?: boolean },
): boolean {
	if (options.isAutoCloseTask) return false;
	const hasChecks = Boolean(spec?.checks && spec.checks.length > 0);
	if (hasChecks) return true;
	if (options.hasWorktree && spec?.integration && spec.integration !== "never") return true;
	const mode = resolveEffectiveReviewMode(spec, policy);
	if (mode === "required" || mode === "auto") {
		// Without an explicit task-level `acceptance`, only apply project-level `defaultReview` to worktree-bearing write tasks
		// so pure read-only queries / coordination tasks are never unexpectedly routed through code review.
		if (!spec?.review && !spec?.reviewer && (!options.hasWorktree || options.isManagerTask)) {
			return false;
		}
		return true;
	}
	return false;
}

/** Resolve effective pre-merge integration verification mode (`"on-overlap"` by default when checks exist on an isolated worktree). */
export function resolveEffectiveIntegrationMode(
	spec: TaskAcceptanceSpec | undefined,
	options: { hasIsolatedWorktree: boolean },
): AcceptanceIntegrationMode {
	if (spec?.integration) return spec.integration;
	if (options.hasIsolatedWorktree && spec?.checks && spec.checks.length > 0) return "on-overlap";
	return "never";
}

export interface EffectiveAutoReworkPolicy {
	maxRounds: number;
	on: AcceptanceAutoReworkTrigger[];
}

/**
 * Resolve effective automatic rework policy for a task in the acceptance pipeline.
 * Defaults to project `defaultAutoReworkMaxRounds` (default `2`) and `["check_failed", "changes_required"]`
 * unless the superior explicitly overrides or disables it via `acceptance.autoRework`.
 */
export function resolveEffectiveAutoRework(
	spec: TaskAcceptanceSpec | undefined,
	policy: AcceptancePolicyConfig | undefined,
): EffectiveAutoReworkPolicy {
	if (spec?.autoRework === false) {
		return { maxRounds: 0, on: [] };
	}
	if (spec?.autoRework) {
		const maxRounds = Math.min(MAX_AUTO_REWORK_ROUNDS, Math.max(0, Math.floor(spec.autoRework.maxRounds)));
		const on = spec.autoRework.on?.length ? [...spec.autoRework.on] : [...DEFAULT_AUTO_REWORK_TRIGGERS];
		return { maxRounds, on };
	}
	const rawDefault = policy?.defaultAutoReworkMaxRounds;
	const maxRounds =
		typeof rawDefault === "number" && Number.isFinite(rawDefault)
			? Math.min(MAX_AUTO_REWORK_ROUNDS, Math.max(0, Math.floor(rawDefault)))
			: DEFAULT_AUTO_REWORK_MAX_ROUNDS;
	return { maxRounds, on: maxRounds > 0 ? [...DEFAULT_AUTO_REWORK_TRIGGERS] : [] };
}

const REVIEWER_EXPLICIT_ESCALATE_RE =
	/(?:^|\n)\s*(?:[-*•#`*\[\s]*)?(?:escalat(?:e|ed|ing)\s*:|\[escalate\b|needs_boss\b|升级\s*[:：])/i;

const REVIEWER_SEMANTIC_ESCALATE_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{
		label: "architecture decision",
		re: /\b(?:architecture decision|architectural decision|design decision|breaking (?:api|contract|schema) change)\b|架构决策|架构调整|重大设计决策/i,
	},
	{
		label: "scope or requirement change",
		re: /\b(?:expand(?:ing)? scope|scope change|out of scope|requirement change|change(?:s|d)? (?:original )?requirements?|re-?scope)\b|扩大(?:修改)?范围|变更需求|需求变更|修改原始需求/i,
	},
	{
		label: "cross-department dependency",
		re: /\b(?:cross-?department(?:al)?|cross-?dept)\b|跨部门/i,
	},
	{
		label: "superior arbitration requested",
		re: /\b(?:needs? boss|escalat(?:e|ing) to boss|boss decision|disagree(?:ment)? with (?:worker|reviewer))\b|需要\s*boss|交由\s*boss|升级给\s*boss|存在分歧/i,
	},
];

const WORKER_DISAGREEMENT_RE =
	/\b(?:disagree|escalat(?:e|ing) to boss|needs? boss|out of scope|scope change|requirement change|architecture decision|cannot fix without)\b|存在分歧|不同意|需要\s*boss|交由\s*boss|扩大(?:修改)?范围|需求变更|架构决策/i;

/** Detect whether a reviewer report explicitly asks for superior escalation or flags architecture/scope/cross-dept decisions. */
export function detectReviewerEscalation(reviewText: string | undefined): string | undefined {
	if (!reviewText || !reviewText.trim()) return undefined;
	if (REVIEWER_EXPLICIT_ESCALATE_RE.test(reviewText)) {
		return "explicit Escalate marker";
	}
	for (const pattern of REVIEWER_SEMANTIC_ESCALATE_PATTERNS) {
		if (pattern.re.test(reviewText)) {
			return pattern.label;
		}
	}
	return undefined;
}

/** Detect whether a worker's `reworkResponse` signals disagreement or requests superior scope/architecture arbitration. */
export function detectWorkerDisagreement(reworkResponse: string | undefined): boolean {
	if (!reworkResponse || !reworkResponse.trim()) return false;
	return WORKER_DISAGREEMENT_RE.test(reworkResponse);
}

export interface AutoReworkEscalationInput {
	trigger: AcceptanceAutoReworkTrigger;
	policy: EffectiveAutoReworkPolicy;
	usedRounds: number;
	currentSignature?: string;
	lastSignature?: string;
	outOfScopeFiles?: readonly string[];
	reviewText?: string;
	workerReworkResponse?: string;
}

export interface AutoReworkDecision {
	allow: boolean;
	reason?: string;
}

/**
 * Pure guardrail deciding whether a failed acceptance check or review rejection can safely enter
 * an automated worker rework loop, or must immediately escalate to the superior (`[ACCEPT BLOCKED]`).
 */
export function evaluateAutoReworkEscalation(input: AutoReworkEscalationInput): AutoReworkDecision {
	if (input.policy.maxRounds <= 0) {
		return { allow: false, reason: "auto-rework disabled" };
	}
	if (!input.policy.on.includes(input.trigger)) {
		return { allow: false, reason: `trigger "${input.trigger}" not enabled for auto-rework` };
	}
	if (input.usedRounds >= input.policy.maxRounds) {
		return { allow: false, reason: `auto-rework limit reached (${input.usedRounds}/${input.policy.maxRounds})` };
	}
	if (input.outOfScopeFiles && input.outOfScopeFiles.length > 0) {
		return {
			allow: false,
			reason: `out-of-scope edits outside writeScope (${input.outOfScopeFiles.slice(0, 3).join(", ")})`,
		};
	}
	if (input.currentSignature && input.lastSignature && input.currentSignature === input.lastSignature) {
		return { allow: false, reason: "repeated identical failure across consecutive auto-rework rounds" };
	}
	if (input.trigger === "changes_required" || input.trigger === "gaps_found") {
		const escalation = detectReviewerEscalation(input.reviewText);
		if (escalation) {
			return { allow: false, reason: `reviewer escalated to superior (${escalation})` };
		}
	}
	if (detectWorkerDisagreement(input.workerReworkResponse)) {
		return { allow: false, reason: "disagreement or escalation flagged between worker and reviewer" };
	}
	return { allow: true };
}

/** Render a structured `[Integration Drift]` block when base advancement affects or overlaps this task. Returns `""` when no drift exists. */
export function formatIntegrationDriftBlock(report: IntegrationDriftReport | undefined): string {
	if (!report) return "";
	if (report.aheadCommits <= 0 && !report.diverged && !report.worktreeModifiedAfterDeliver) return "";
	const lines: string[] = ["[Integration Drift]"];
	if (report.diverged) {
		lines.push(`  Base diverged${report.baseBranch ? ` on ${report.baseBranch}` : ""}`);
	} else if (report.aheadCommits > 0) {
		lines.push(
			`  Base advanced: ${report.aheadCommits} commit${report.aheadCommits === 1 ? "" : "s"}${report.baseBranch ? ` on ${report.baseBranch}` : ""}`,
		);
	}
	if (report.worktreeModifiedAfterDeliver) {
		lines.push("  Worktree modified after deliver");
	}
	if (report.overlappingFiles.length > 0) {
		lines.push("  Changed files overlapping this task:");
		for (const f of report.overlappingFiles.slice(0, 8)) {
			lines.push(`    ${f}`);
		}
		if (report.overlappingFiles.length > 8) {
			lines.push(`    … (+${report.overlappingFiles.length - 8} more)`);
		}
	}
	if (report.relatedModuleFiles.length > 0) {
		lines.push("  Related module files changed on base:");
		// Group sibling files by parent directory: a single file in a directory stays explicit (high signal), while
		// multiple untouched sibling files in the same directory collapse into one compact count line.
		const byDir = new Map<string, string[]>();
		for (const f of report.relatedModuleFiles) {
			const slash = f.lastIndexOf("/");
			const dir = slash > 0 ? f.slice(0, slash) : ".";
			const list = byDir.get(dir);
			if (list) list.push(f);
			else byDir.set(dir, [f]);
		}
		const formattedEntries = [...byDir.entries()].map(([dir, files]) =>
			files.length === 1
				? files[0]!
				: dir === "."
					? `(+${files.length} sibling files at root)`
					: `${dir}/ (+${files.length} sibling files)`,
		);
		for (const entry of formattedEntries.slice(0, 6)) {
			lines.push(`    ${entry}`);
		}
		if (formattedEntries.length > 6) {
			lines.push(`    … (+${formattedEntries.length - 6} more)`);
		}
	}
	if (report.affectedSymbols.length > 0) {
		lines.push("  Potentially affected symbols:");
		lines.push(`    ${report.affectedSymbols.slice(0, 8).join(", ")}`);
	}
	if (report.verificationNotes.length > 0) {
		lines.push("  Verification:");
		for (const note of report.verificationNotes) {
			lines.push(`    ${note}`);
		}
	}
	return lines.join("\n");
}

export interface AcceptanceCardDiffCategory {
	category: "source" | "tests" | "config" | "docs" | "other";
	files: number;
	added: number;
	deleted: number;
	binary?: number;
}

export interface AcceptanceCardInput {
	taskId: string;
	title?: string;
	target: string;
	targetLabel: string;
	version: number;
	hasWorktree: boolean;
	diffStat?: {
		files: number;
		added: number;
		deleted: number;
		binary?: number;
		byCategory?: readonly AcceptanceCardDiffCategory[];
	};
	/** Compact conclusion-first deliverable brief (rootCause, fix/summary, verification items, risks, remainingIssues). */
	decision?: DeliverableDecisionBrief;
	state: TaskAcceptanceState;
	driftText: string;
	driftReport?: IntegrationDriftReport;
	deliverableRelPath?: string;
	reviewerLabel?: string;
	reviewSummary?: string;
	reworkCount?: number;
}

const ACCEPTANCE_DIFF_CATEGORY_LABELS: Record<AcceptanceCardDiffCategory["category"], string> = {
	source: "Source",
	tests: "Tests",
	config: "Config",
	docs: "Docs",
	other: "Other",
};

function formatCheckLineRows(checks: readonly AcceptanceCheckResult[]): Array<[label: string, value: string]> {
	const rows: Array<[label: string, value: string]> = [];
	for (const check of checks) {
		const cacheTag = check.cached ? ` (cached · ${check.cachedFrom ?? "verified"})` : "";
		if (check.summary && check.summary.length > 0) {
			for (const entry of check.summary) {
				const icon = check.ok ? "✓ " : "✗ ";
				rows.push([entry.name, `${icon}${entry.status}${cacheTag}`]);
			}
		} else {
			const shortCmd = check.command.length > 36 ? `${check.command.slice(0, 35)}…` : check.command;
			rows.push([shortCmd, check.ok ? `✓ PASS${cacheTag}` : `✗ FAIL (exit ${check.exitCode ?? "?"})`]);
		}
	}
	return rows;
}

/**
 * Render the concise, decision-ready `[ACCEPT]` or `[ACCEPT BLOCKED]` summary card delivered to Boss/Manager
 * once the automated acceptance pipeline settles.
 */
export function formatAcceptanceCard(input: AcceptanceCardInput): string {
	const headerTitle = input.title ? ` · ${input.title}` : "";
	const isBlocked = input.state.stage === "blocked";
	const banner = isBlocked
		? `[ACCEPT BLOCKED] ${input.taskId}${headerTitle} (${input.targetLabel} · v${input.version})`
		: `[ACCEPT] ${input.taskId}${headerTitle} (${input.targetLabel} · v${input.version})`;

	const rows: Array<[string, string]> = [];
	const decision = input.decision;
	if (decision?.rootCause) {
		rows.push(["Root cause", decision.rootCause]);
	}
	if (decision?.summary) {
		const fixLabel = input.hasWorktree || decision.rootCause ? "Fix" : "Summary";
		rows.push([fixLabel, decision.summary]);
	}

	if (input.diffStat) {
		const { files, added, deleted, binary, byCategory } = input.diffStat;
		const binPart = binary ? ` (${binary} binary)` : "";
		rows.push(["Diff", `${files} file${files === 1 ? "" : "s"} +${added}/-${deleted}${binPart}`]);
		if (byCategory && byCategory.length > 0) {
			for (const entry of byCategory) {
				const catName = ACCEPTANCE_DIFF_CATEGORY_LABELS[entry.category].padEnd(8);
				const filePart = `${entry.files} file${entry.files === 1 ? "" : "s"}`.padEnd(9);
				const binCatPart = entry.binary ? ` (${entry.binary} binary)` : "";
				rows.push(["", `${catName}${filePart}+${entry.added}/-${entry.deleted}${binCatPart}`]);
			}
		}
	} else if (input.hasWorktree) {
		rows.push(["Diff", "worktree"]);
	} else {
		rows.push(["Diff", "no worktree"]);
	}

	if (decision?.verification && decision.verification.length > 0) {
		const reproNames = decision.verification
			.filter((item) => item.reproducedBeforeFix === true)
			.map((item) => item.name);
		if (reproNames.length > 0) {
			rows.push(["Repro", `✓ reproduced before fix (${reproNames.slice(0, 2).join(", ")})`]);
		}
		decision.verification.forEach((item, idx) => {
			const icon = item.result === "passed" ? "✓" : item.result === "failed" ? "✗" : "○";
			const detailPart = item.detail ? ` — ${item.detail}` : "";
			rows.push([idx === 0 ? "Verify" : "", `${icon} ${item.name} (${item.result})${detailPart}`]);
		});
	} else if (decision?.verificationSummary && input.state.checks.length === 0) {
		rows.push(["Verify", decision.verificationSummary]);
	}

	rows.push(...formatCheckLineRows(input.state.checks));

	if (input.state.reviewDecision === "exempt") {
		rows.push(["Review", `exempt (${input.state.exemptReason ?? "policy"})`]);
	} else if (input.state.reviewDecision === "skipped") {
		rows.push(["Review", "skipped"]);
	} else if (input.state.reviewDecision === "required") {
		if (input.state.stage === "ready") {
			const who = input.reviewerLabel ?? input.state.reviewer ?? "reviewer";
			rows.push(["Review", `✓ approved by ${who}`]);
		} else if (input.state.stage === "blocked" && input.state.blockReason) {
			rows.push(["Review", `✗ ${input.state.blockReason}`]);
		}
	}

	if (input.state.integrationStatus && input.state.integrationStatus !== "not_needed") {
		const intLabel =
			input.state.integrationStatus === "passed"
				? `✓ PASS${input.state.integrationBaseSha ? ` (on ${input.state.integrationBaseSha.slice(0, 8)})` : ""}`
				: input.state.integrationStatus === "conflict"
					? `✗ CONFLICT${input.state.integrationConflictFiles?.length ? ` (${input.state.integrationConflictFiles.slice(0, 3).join(", ")})` : ""}`
					: "✗ FAIL";
		rows.push(["Integration", intLabel]);
	}

	if (input.state.autoReworkCount && input.state.autoReworkCount > 0) {
		const n = input.state.autoReworkCount;
		rows.push([
			"Auto-rework",
			isBlocked ? `${n} round${n === 1 ? "" : "s"} attempted` : `${n} round${n === 1 ? "" : "s"} resolved`,
		]);
	}
	if (isBlocked && input.state.autoReworkEscalationReason) {
		rows.push(["Escalated", input.state.autoReworkEscalationReason]);
	}

	const driftSummary = input.driftReport?.summary ?? input.driftText;
	rows.push(["Drift", driftSummary === "none" ? "✓ none" : driftSummary]);

	if (decision?.risks && decision.risks.length > 0) {
		decision.risks.forEach((risk, idx) => {
			rows.push([idx === 0 ? "Risks" : "", risk]);
		});
	} else if (decision?.noKnownRisks) {
		rows.push(["Risks", "None known"]);
	}
	if (decision?.remainingIssues && decision.remainingIssues.length > 0) {
		decision.remainingIssues.forEach((item, idx) => {
			rows.push([idx === 0 ? "Follow-up" : "", item]);
		});
	}

	const labelWidth = Math.max(10, ...rows.map(([label]) => (label ? label.length + 2 : 0)));
	const lines: string[] = [banner];
	for (const [label, value] of rows) {
		lines.push(`  ${label.padEnd(labelWidth)}${value}`);
	}

	const showDriftDetails = Boolean(
		input.driftReport &&
			(input.driftReport.overlappingFiles.length > 0 ||
				input.driftReport.relatedModuleFiles.length > 0 ||
				input.driftReport.affectedSymbols.length > 0 ||
				(input.state.integrationStatus && input.state.integrationStatus !== "not_needed")),
	);
	if (showDriftDetails) {
		const driftBlock = formatIntegrationDriftBlock(input.driftReport);
		if (driftBlock) {
			lines.push("", driftBlock);
		}
	}

	if (isBlocked) {
		const failedCheck =
			input.state.integrationChecks?.find((c) => !c.ok) ?? input.state.checks.find((c) => !c.ok);
		if (failedCheck?.errorSnippet) {
			lines.push(`  Failure   ${failedCheck.errorSnippet}`);
		}
		if (failedCheck?.logPath) {
			lines.push(`  Log       ${failedCheck.logPath}`);
		}
		if (!failedCheck && input.state.blockReason) {
			lines.push(`  Reason    ${input.state.blockReason}`);
		}
		const totalReworks = Math.max(input.reworkCount ?? 0, input.state.autoReworkCount ?? 0);
		if (totalReworks >= 2) {
			lines.push(
				`  [Context Hint] Repeated rework (${totalReworks} rounds) failed to converge; consider rework_task({ taskId: "${input.taskId}", contextMode: "fresh", text: "..." }).`,
			);
		}
		lines.push(`[next] rework_task({ taskId: "${input.taskId}", text: "..." })`);
	} else {
		if (input.deliverableRelPath) {
			lines.push(`  Report    ${input.deliverableRelPath}`);
		}
		lines.push(input.hasWorktree ? "  Ready to merge" : "  Ready to settle");
		lines.push(
			input.hasWorktree
				? `[next] finish_task({ taskId: "${input.taskId}", merge: true }) | rework_task`
				: `[next] finish_task({ taskId: "${input.taskId}" }) | rework_task`,
		);
	}

	return lines.join("\n");
}

/** Compact one-line summary of passing acceptance checks for inline `[READY] ACCEPT` rows and auto-dispatched reviewer prompts. */
export function compactAcceptanceEvidence(state: TaskAcceptanceState | undefined): string | undefined {
	if (!state) return undefined;
	const parts: string[] = [];
	for (const check of state.checks) {
		if (!check.ok) continue;
		if (check.summary && check.summary.length > 0) {
			for (const entry of check.summary.slice(0, 2)) {
				parts.push(`${entry.name} ${entry.status}`);
			}
		} else {
			parts.push("check PASS");
		}
	}
	if (state.reviewDecision === "exempt") {
		parts.push(`exempt (${state.exemptReason ?? "policy"})`);
	}
	if (parts.length === 0) return undefined;
	return parts.slice(0, 3).join(" · ");
}
