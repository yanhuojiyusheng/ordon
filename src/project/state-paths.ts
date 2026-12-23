/**
 * Shared pure relative state-layout constants and filename sanitizers.
 * Zero runtime dependencies so both Host modules and Node `--experimental-strip-types`
 * Rack modules share one canonical layout definition.
 */

/**
 * Root directory of steward state.
 *
 * Lives in `.pi/steward` rather than `.steward` at the repo root so project-level state stays
 * grouped under `.pi/`.
 */
export const STEWARD_DIR = ".pi/steward";
/** Legacy location: old projects may still have `.steward/`. */
export const LEGACY_STEWARD_DIR = ".steward";
/** Cross-process SQLite lock root (kept outside `.pi/steward` so worktree diffs never see lock churn). */
export const STEWARD_LOCK_DIR = ".pi/steward-locks";
/** All Steward state directories excluded from Git merge/diff/status project pathspecs. */
export const STATE_PATHS = [STEWARD_DIR, STEWARD_LOCK_DIR, LEGACY_STEWARD_DIR] as const;

/** Filename of the shared pause state snapshot inside a team root (`<stewardRoot>/pause-state.json`). */
export const PAUSE_STATE_FILE = "pause-state.json";
/** Relative path of the archived workflow ledger inside a team root (`<stewardRoot>/...`). */
export const WORKFLOW_HISTORY_REL = "logs/workflow-history.jsonl";
/** Directory name holding per-task verification ledgers inside a team root. */
export const VERIFICATION_DIR_NAME = "verification";
/** Directory name holding per-worktree index entries inside a team root. */
export const WORKTREE_INDEX_DIR_NAME = "worktree-index";

export function safeTaskVerificationSegment(taskId: string): string {
	return taskId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 96);
}

export function verificationFileRel(taskId: string): string | undefined {
	const safe = safeTaskVerificationSegment(taskId);
	return safe ? `${VERIFICATION_DIR_NAME}/${safe}.json` : undefined;
}

export function safeWorktreeIndexSlug(id: string): string {
	return id.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

export function worktreeIndexFileRel(id: string): string | undefined {
	const safe = safeWorktreeIndexSlug(id);
	return safe ? `${WORKTREE_INDEX_DIR_NAME}/${safe}.json` : undefined;
}
