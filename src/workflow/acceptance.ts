/**
 * Pure integration-check and `[Integration Drift]` formatting primitives shared by workflow `run`
 * nodes, worktree inspection, and verification storage.
 *
 * Zero external or runtime dependencies so both host modules and strip-types rack modules can
 * safely import types and helpers from here.
 */

export const ACCEPTANCE_INTEGRATION_MODES = ["never", "on-overlap", "always"] as const;
export type AcceptanceIntegrationMode = (typeof ACCEPTANCE_INTEGRATION_MODES)[number];

export interface AcceptanceCheckSummaryEntry {
	name: string;
	status: string;
}

export interface AcceptanceCheckResult {
	command: string;
	ok: boolean;
	exitCode?: number | null;
	durationMs: number;
	/** 1-based step index within the gate run (populated for explicit multi-step arrays and expanded stateless `&&` chains). */
	stepIndex?: number;
	/** Total number of steps in the gate run. */
	totalSteps?: number;
	summary?: AcceptanceCheckSummaryEntry[];
	errorSnippet?: string;
	/** ANSI-stripped, M13-redacted tail of `stderr` (falling back to `stdout` when `stderr` is empty) on failure. */
	stderrTail?: string;
	logPath?: string;
	/** `true` when this check was satisfied by reusing a verified pass with the exact same live worktree content fingerprint. */
	cached?: boolean;
	/** Origin of the reused verification pass (`worker`, `reviewer`, `host`, or `bg`). */
	cachedFrom?: "worker" | "reviewer" | "host" | "bg";
	/** Epoch ms when the reused verification pass originally succeeded. */
	cachedAt?: number;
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

const INTEGRATION_MODE_SET = new Set<string>(ACCEPTANCE_INTEGRATION_MODES);

export function isAcceptanceIntegrationMode(value: unknown): value is AcceptanceIntegrationMode {
	return typeof value === "string" && INTEGRATION_MODE_SET.has(value);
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
