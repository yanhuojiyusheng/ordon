/**
 * Pure configurable acceptance pipeline types, normalization, review-exemption policy evaluation,
 * and `[ACCEPT]` / `[ACCEPT BLOCKED]` summary card formatting.
 *
 * Zero non-`node:*` runtime dependencies so both host modules and strip-types rack modules
 * can safely import types and helpers from here.
 */

export const ACCEPTANCE_REVIEW_MODES = ["required", "optional", "none", "auto"] as const;
export type AcceptanceReviewMode = (typeof ACCEPTANCE_REVIEW_MODES)[number];

export const ACCEPTANCE_INTEGRATION_MODES = ["never", "on-overlap", "always"] as const;
export type AcceptanceIntegrationMode = (typeof ACCEPTANCE_INTEGRATION_MODES)[number];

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
const INTEGRATION_STATUS_SET = new Set<string>(["not_needed", "passed", "conflict", "failed"]);
const RUN_STAGE_SET = new Set<string>(["verifying", "waiting_reviewer", "reviewing", "ready", "blocked"]);
const GIT_PUSH_RE = /(?:^|[\s;|&`(])git(?:\s+-[^\s]+)*\s+push\b/i;

export function isAcceptanceReviewMode(value: unknown): value is AcceptanceReviewMode {
	return typeof value === "string" && REVIEW_MODE_SET.has(value);
}

export function isAcceptanceIntegrationMode(value: unknown): value is AcceptanceIntegrationMode {
	return typeof value === "string" && INTEGRATION_MODE_SET.has(value);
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
			if (GIT_PUSH_RE.test(trimmed)) {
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

	if (reviewer && review === "none") {
		throw new Error('acceptance cannot set both reviewer and review: "none".');
	}
	if (!checks?.length && !review && !reviewer && !integration) return undefined;
	return {
		...(checks?.length ? { checks } : {}),
		...(review ? { review } : reviewer ? { review: "required" } : {}),
		...(reviewer ? { reviewer } : {}),
		...(integration ? { integration } : {}),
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
						.filter((c): c is string => typeof c === "string" && c.trim().length > 0 && !GIT_PUSH_RE.test(c))
						.map((c) => c.trim()),
				),
			].slice(0, MAX_ACCEPTANCE_CHECKS)
		: undefined;
	const review = isAcceptanceReviewMode(obj.review) ? obj.review : undefined;
	const reviewer = typeof obj.reviewer === "string" && obj.reviewer.trim() ? obj.reviewer.trim() : undefined;
	const integration = isAcceptanceIntegrationMode(obj.integration) ? obj.integration : undefined;
	if (!checks?.length && !review && !reviewer && !integration) return undefined;
	return {
		...(checks?.length ? { checks } : {}),
		...(review ? { review } : {}),
		...(reviewer ? { reviewer } : {}),
		...(integration ? { integration } : {}),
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

const DOC_FILE_RE = /(?:^|\/)(?:README|CHANGELOG|HISTORY|CONTRIBUTING|LICENSE|NOTICE|AGENTS)(?:\.[^/]+)?$|\.(?:md|mdx|txt|rst|adoc)$/i;
const DOC_DIR_RE = /^docs\//i;

export function isDocPath(filePath: string): boolean {
	const norm = normalizeRepoRelPath(filePath);
	if (!norm) return false;
	return DOC_DIR_RE.test(norm) || DOC_FILE_RE.test(norm);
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
		for (const f of report.relatedModuleFiles.slice(0, 6)) {
			lines.push(`    ${f}`);
		}
		if (report.relatedModuleFiles.length > 6) {
			lines.push(`    … (+${report.relatedModuleFiles.length - 6} more)`);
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

export interface AcceptanceCardInput {
	taskId: string;
	title?: string;
	target: string;
	targetLabel: string;
	version: number;
	hasWorktree: boolean;
	diffStat?: { files: number; added: number; deleted: number; binary?: number };
	state: TaskAcceptanceState;
	driftText: string;
	driftReport?: IntegrationDriftReport;
	deliverableRelPath?: string;
	reviewerLabel?: string;
	reviewSummary?: string;
}

function formatCheckLineRows(checks: readonly AcceptanceCheckResult[]): Array<[label: string, value: string]> {
	const rows: Array<[label: string, value: string]> = [];
	for (const check of checks) {
		const cacheTag = check.cached ? ` (cached · ${check.cachedFrom ?? "verified"})` : "";
		if (check.summary && check.summary.length > 0) {
			for (const entry of check.summary) {
				rows.push([entry.name, `${entry.status}${cacheTag}`]);
			}
		} else {
			const shortCmd = check.command.length > 36 ? `${check.command.slice(0, 35)}…` : check.command;
			rows.push([shortCmd, check.ok ? `PASS${cacheTag}` : `FAIL (exit ${check.exitCode ?? "?"})`]);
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
	if (input.diffStat) {
		const { files, added, deleted, binary } = input.diffStat;
		const binPart = binary ? ` (${binary} binary)` : "";
		rows.push(["Diff", `${files} file${files === 1 ? "" : "s"} +${added}/-${deleted}${binPart}`]);
	} else if (input.hasWorktree) {
		rows.push(["Diff", "worktree"]);
	} else {
		rows.push(["Diff", "no worktree"]);
	}

	rows.push(...formatCheckLineRows(input.state.checks));

	if (input.state.reviewDecision === "exempt") {
		rows.push(["Review", `exempt (${input.state.exemptReason ?? "policy"})`]);
	} else if (input.state.reviewDecision === "skipped") {
		rows.push(["Review", "skipped"]);
	} else if (input.state.reviewDecision === "required") {
		if (input.state.stage === "ready") {
			const who = input.reviewerLabel ?? input.state.reviewer ?? "reviewer";
			rows.push(["Review", `approved by ${who}`]);
		} else if (input.state.stage === "blocked" && input.state.blockReason) {
			rows.push(["Review", input.state.blockReason]);
		}
	}

	if (input.state.integrationStatus && input.state.integrationStatus !== "not_needed") {
		const intLabel =
			input.state.integrationStatus === "passed"
				? `PASS${input.state.integrationBaseSha ? ` (on ${input.state.integrationBaseSha.slice(0, 8)})` : ""}`
				: input.state.integrationStatus === "conflict"
					? `CONFLICT${input.state.integrationConflictFiles?.length ? ` (${input.state.integrationConflictFiles.slice(0, 3).join(", ")})` : ""}`
					: "FAIL";
		rows.push(["Integration", intLabel]);
	}

	rows.push(["Drift", input.driftReport?.summary ?? input.driftText]);

	const labelWidth = Math.max(10, ...rows.map(([label]) => label.length + 2));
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
