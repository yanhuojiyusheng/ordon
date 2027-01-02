import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { reclaimTeamSandboxCache } from "../workflow/readonly.ts";
import { readRegularFileSync } from "../workflow/safe-read-file.ts";
import { replaceFileAtomic } from "./atomic-file.ts";
import { withStateLock } from "./lock.ts";

import { LEGACY_ORDON_DIR, PAUSE_STATE_FILE, ORDON_DIR, ORDON_LOCK_DIR } from "./state-paths.ts";

export { LEGACY_ORDON_DIR, ORDON_DIR, ORDON_LOCK_DIR };
/** Default team name (with no name chosen, state lives in `.pi/ordon/teams/default/`). */
export const DEFAULT_TEAM = "default";
/** Team root directory name (all teams live under `.pi/ordon/teams/<name>/`, the default team under `teams/default/`). */
export const TEAMS_DIR = "teams";
/** Name of the project's default active-team pointer file (`.pi/ordon/active-team`). */
export const ACTIVE_TEAM_FILE = "active-team";

const TEAM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Validate and normalize a team name (empty or `"default"` means the default team; illegal characters or path traversal throw). */
export function normalizeTeamName(name?: string): string {
	const trimmed = (name ?? "").trim();
	if (!trimmed || trimmed === DEFAULT_TEAM) return DEFAULT_TEAM;
	if (trimmed === "." || trimmed === ".." || !TEAM_NAME_RE.test(trimmed)) {
		throw new Error(`Invalid team name: ${JSON.stringify(name)} (only 1-64 chars from letters, digits and . _ -, and it must start with a letter or digit)`);
	}
	return trimmed;
}

/** Only accepts named team names (rejects `"default"`), used by create / delete. */
export function assertNamedTeam(name: string): string {
	const normalized = normalizeTeamName(name);
	if (normalized === DEFAULT_TEAM) {
		throw new Error(`"${DEFAULT_TEAM}" is the built-in default team name; pick another name`);
	}
	return normalized;
}

/**
 * User-level global config file path (defaults to `~/.pi/ordon/config.json`).
 * The env var `PI_ORDON_GLOBAL_CONFIG` can override it; empty or `"none"` disables global config (used for test isolation).
 */
export function globalConfigPath(): string | undefined {
	const override = process.env.PI_ORDON_GLOBAL_CONFIG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), ORDON_DIR, "config.json");
}

/**
 * Layout inside the state directory.
 *
 * Every path derives from the root, so no string concatenation is scattered around.
 */
export interface OrdonPaths {
	/** Project directory, so the roster can record the project root. */
	projectRoot: string;
	/** Current team name (defaults to `"default"`, i.e. `.pi/ordon/teams/<name>/`). */
	teamName: string;
	/** State directory root (all teams under `.pi/ordon/teams/<name>`, the default team under `.pi/ordon/teams/default`). */
	root: string;
	/** Cross-process lock files, kept when state is cleared (all teams isolated under `.pi/ordon-locks/teams/<name>`). */
	locks: string;
	/** Project-shared config file (`.pi/ordon/config.json`, backing the three-layer config inheritance). */
	projectConfig: string;
	/** Project-shared tmp directory (`.pi/ordon/tmp/`; boss and members drop temp logs/verification artifacts there, swept by TTL, and `/ordon clear --tmp` empties it manually). */
	tmp: string;
	/** Role prompts, human-editable */
	agents: string;
	/** Roster: departments + members tables */
	team: string;
	/** Per-member isolated state directories (`members/<dir>/{session.jsonl,status.json,notes.md,worktrees/,deliverables/}`). */
	members: string;
	/** Per-department isolated workspace directories (`departments/<dept-id>/worktree/`). */
	departments: string;
	/** Unfinished tasks stored per front-end session. */
	tasks: string;
	/** Ledger of all unclosed tasks (including pending_review, kept across restarts until finish_task closes them) */
	assignedTasks: string;
	/** Optional config override */
	config: string;
	/** Confirmed staffing plan (human-readable markdown) */
	plan: string;
	/** Unconfirmed draft body (read by `/ordon plan` and the approval dialog's "view full text"). */
	planDraft: string;
	/** Root shared board: boss writes global goals/constraints/baselines */
	board: string;
	/** Department-level shared board directory in the active team root (`.pi/ordon/teams/<name>/boards/<dept>.md`) */
	boards: string;
	/** Compact facts auto-shared by finished tasks (read-only across members within the same task) */
	facts: string;
	/** Runtime log directory in the active team root (`.pi/ordon/teams/<name>/logs/`) */
	logs: string;
	/** Task-level collaboration metrics (JSONL, one line appended per settled task) */
	metrics: string;
	/** Active live-DAG workflow ledger (`.pi/ordon/teams/<name>/workflows.json`) */
	workflows: string;
	/** Archived completed/cancelled workflow history (JSONL, kept across restarts) */
	workflowHistory: string;
	/** Ledger of closed/stopped task history (JSONL, kept across restarts) */
	taskHistory: string;
	/** Objective per-member capability & completion profiles (JSON, resettable independently of task-history.jsonl) */
	memberProfiles: string;
	/** `/ordon view` collaboration message timeline (JSONL, kept across restarts) */
	timeline: string;
	/** Turn-level token trace log (JSONL, one line per model round trip) */
	tokenTrace: string;
	/** Hire approval requests waiting for the user (used for the first team build; kept across sessions and restarts) */
	approval: string;
	/** Departure archive (fire / department dissolution): handover summaries live here */
	archive: string;
}

/**
 * Project-level ordon root (without a team subdirectory): holds **project-level** files such as `teams/`,
 * `active-team` and `config.json`. The new location `.pi/ordon` wins; when the new location has no project-level
 * state yet but the legacy `.ordon/teams/` exists, keep reading the legacy directory.
 */
export function projectOrdonRoot(root: string): string {
	const next = join(root, ORDON_DIR);
	const legacy = join(root, LEGACY_ORDON_DIR);
	if (!existsSync(next)) return existsSync(legacy) ? legacy : next;
	const hasNextState =
		existsSync(join(next, TEAMS_DIR)) ||
		existsSync(join(next, ACTIVE_TEAM_FILE)) ||
		existsSync(join(next, "config.json"));
	return !hasNextState && existsSync(join(legacy, TEAMS_DIR)) ? legacy : next;
}

/**
 * Existing team state directory for the given team (including `default`): new `.pi/ordon/teams/<name>` first,
 * legacy `.ordon/teams/<name>` as fallback. If new `teams/default` is an empty shell (no `team.json`) while
 * legacy `teams/default/team.json` exists, prefer the legacy location.
 */
function existingTeamDir(root: string, teamName: string): string | undefined {
	const nextDir = join(root, ORDON_DIR, TEAMS_DIR, teamName);
	const legacyDir = join(root, LEGACY_ORDON_DIR, TEAMS_DIR, teamName);
	if (teamName === DEFAULT_TEAM) {
		if (existsSync(join(nextDir, "team.json"))) return nextDir;
		if (existsSync(join(legacyDir, "team.json"))) return legacyDir;
	}
	if (existsSync(nextDir)) return nextDir;
	if (existsSync(legacyDir)) return legacyDir;
	return undefined;
}

/**
 * State directory root for the default team `default`: always `.pi/ordon/teams/default` (no longer flat under `.pi/ordon/`).
 */
export function defaultTeamRoot(root: string): string {
	return existingTeamDir(root, DEFAULT_TEAM) ?? join(projectOrdonRoot(root), TEAMS_DIR, DEFAULT_TEAM);
}

/** Look up an existing named team directory (new location first, legacy fallback). */
function namedTeamDir(root: string, teamName: string): string | undefined {
	return existingTeamDir(root, teamName);
}

/** Project-level shared tmp directory path (`.pi/ordon/tmp`, or legacy `.ordon/tmp` while the project still resolves to legacy state). */
export function projectTmpDir(root: string): string {
	return join(projectOrdonRoot(root), "tmp");
}

/**
 * Every valid project-shared tmp directory that manual `/ordon clear` must empty.
 *
 * New projects only use `<root>/.pi/ordon/tmp`. Legacy `.ordon` projects resolve `projectTmpDir` to
 * `<root>/.ordon/tmp`, while the sandbox writer (`resolveSafeOrdonTmpDir`) always targets `.pi/ordon/tmp`, so
 * artifacts may exist in both locations. The legacy path is included only when this project still resolves to
 * `.ordon`; normal new projects never return or touch `.ordon`.
 */
export function projectTmpDirs(root: string): string[] {
	const primary = projectTmpDir(root);
	const sandboxTmp = join(root, ORDON_DIR, "tmp");
	return primary === sandboxTmp ? [primary] : [primary, sandboxTmp];
}

/**
 * Project-level sandbox toolchain cache root, always `<root>/.pi/ordon/sandbox-cache`.
 *
 * The sandbox writer (`resolveSafeOrdonCacheDir` / `reclaimTeamSandboxCache`) hardcodes the new `.pi/ordon` location
 * regardless of legacy `.ordon` team state, so clearing must target the same directory; deriving it from
 * `projectOrdonRoot` pointed `/ordon clear --cache` at a non-existent `.ordon/sandbox-cache` in legacy projects.
 */
export function projectSandboxCacheDir(root: string): string {
	return join(root, ORDON_DIR, "sandbox-cache");
}

/** Directory holding the per-team roster version stamps, at the project level (`.pi/ordon/roster-version/`). */
const ROSTER_VERSION_DIR = "roster-version";

/**
 * Path of the monotonic roster version stamp of a team: `{ "revision": n, "clearedAt": iso }`.
 *
 * It lives at the **project level** (next to `config.json`), never inside the team state directory, so `wipeOrdonState` /
 * `deleteTeamState` can remove the roster (`team.json`) without losing the version watermark: a session that took its roster
 * snapshot before the wipe must never write that snapshot back (the stamp makes its revision older than an empty roster's).
 */
export function rosterStampFile(root: string, teamName?: string): string {
	return join(projectOrdonRoot(root), ROSTER_VERSION_DIR, `${normalizeTeamName(teamName)}.json`);
}

/** Read a JSON document's `revision` field as a sane non-negative number (anything else counts as 0). */
function revisionOf(raw: unknown): number {
	if (typeof raw !== "object" || raw === null) return 0;
	const revision = (raw as { revision?: unknown }).revision;
	return typeof revision === "number" && Number.isFinite(revision) && revision > 0 ? revision : 0;
}

/** Highest roster revision this team ever reached, as recorded by a wipe/delete; a missing or corrupt stamp reads as 0 and never throws. */
export function rosterStampRevision(root: string, teamName?: string): number {
	// Non-blocking read: a FIFO/special file at the stamp path must read as "no stamp" (0) instead of hanging startup.
	const text = readRegularFileSync(rosterStampFile(root, teamName));
	if (text === undefined) return 0;
	try {
		return revisionOf(JSON.parse(text));
	} catch {
		return 0;
	}
}

/** Highest revision written into any on-disk `team.json` of this team (tolerant: a missing or corrupt roster only contributes 0). */
function rosterRevisionOnDisk(root: string, teamName: string): number {
	let max = 0;
	for (const dir of teamStateDirs(root, teamName)) {
		// Non-blocking read: a FIFO/special file at team.json is treated like a missing roster.
		const text = readRegularFileSync(join(dir, "team.json"));
		if (text === undefined) continue;
		try {
			const revision = revisionOf(JSON.parse(text));
			if (revision > max) max = revision;
		} catch {
			// Missing or corrupt roster: the stamp only has to dominate revisions that are readable.
		}
	}
	return max;
}

/** Publish the version stamp of `teamName`; called inside the state lock that removed the roster. */
function writeRosterStamp(root: string, teamName: string, revision: number): void {
	const file = rosterStampFile(root, teamName);
	const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
	replaceFileAtomic(tmp, file, (tmpPath) => {
		writeFileSync(tmpPath, `${JSON.stringify({ revision, clearedAt: new Date().toISOString() })}\n`, "utf8");
	});
}

/** Project default active-team pointer file path (`.pi/ordon/active-team`). */
export function activeTeamFile(root: string): string {
	return join(projectOrdonRoot(root), ACTIVE_TEAM_FILE);
}

/** Read the project's persisted default active team (silently falls back to `"default"` when the file is corrupt or points to a missing team). */
export function readActiveTeam(root: string): string {
	// Non-blocking read: a FIFO/special file at the pointer path degrades to the default team instead of hanging startup.
	const text = readRegularFileSync(activeTeamFile(root));
	if (text === undefined) return DEFAULT_TEAM;
	try {
		const raw = text.trim();
		if (!raw || raw === DEFAULT_TEAM) return DEFAULT_TEAM;
		const normalized = normalizeTeamName(raw);
		return namedTeamDir(root, normalized) ? normalized : DEFAULT_TEAM;
	} catch {
		return DEFAULT_TEAM;
	}
}

/** Atomically write the project default active-team pointer (remembers the last chosen team for the next start/new session). */
export function writeActiveTeam(root: string, teamName: string): string {
	const normalized = normalizeTeamName(teamName);
	const file = activeTeamFile(root);
	const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
	replaceFileAtomic(tmp, file, (tmpPath) => {
		writeFileSync(tmpPath, `${normalized}\n`, "utf8");
	});
	return normalized;
}

/**
 * Resolve the team name for this call:
 * 1. An explicit `explicitTeam` is validated strictly and used directly;
 * 2. otherwise read the env var `PI_ORDON_TEAM` (used if legal, ignored if illegal);
 * 3. finally read the project pointer `.pi/ordon/active-team`, falling back to `"default"` when missing or invalid.
 */
export function resolveTeamName(root: string, explicitTeam?: string): string {
	if (explicitTeam !== undefined) return normalizeTeamName(explicitTeam);
	const envTeam = process.env.PI_ORDON_TEAM?.trim();
	if (envTeam) {
		try {
			return normalizeTeamName(envTeam);
		} catch {
			// An illegal env var must not block startup; fall back to the project pointer.
		}
	}
	return readActiveTeam(root);
}

/** List all team names in the project (`"default"` always first, the rest alphabetically). */
export function listTeamNames(root: string): string[] {
	const names = new Set<string>([DEFAULT_TEAM]);
	for (const base of [join(root, ORDON_DIR), join(root, LEGACY_ORDON_DIR)]) {
		const dir = join(base, TEAMS_DIR);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (entry.name !== DEFAULT_TEAM && TEAM_NAME_RE.test(entry.name)) {
				names.add(entry.name);
			}
		}
	}
	return [DEFAULT_TEAM, ...[...names].filter((name) => name !== DEFAULT_TEAM).sort((a, b) => a.localeCompare(b))];
}

/** Whether the given team exists (`"default"` always counts as existing). */
export function teamExists(root: string, teamName: string): boolean {
	const normalized = normalizeTeamName(teamName);
	if (normalized === DEFAULT_TEAM) return true;
	return namedTeamDir(root, normalized) !== undefined;
}

/** Create a new named team directory and return its path layout. */
export function createTeamDir(root: string, teamName: string): OrdonPaths {
	const normalized = assertNamedTeam(teamName);
	const paths = ordonPaths(root, normalized);
	if (existsSync(paths.root)) {
		throw new Error(`Team "${normalized}" already exists`);
	}
	mkdirSync(paths.root, { recursive: true });
	return paths;
}

/**
 * State directory root of the current team (all teams under `.pi/ordon/teams/<name>`, the default team under `.pi/ordon/teams/default`).
 */
export function ordonRoot(root: string, teamName?: string): string {
	const resolved = resolveTeamName(root, teamName);
	return existingTeamDir(root, resolved) ?? join(projectOrdonRoot(root), TEAMS_DIR, resolved);
}

/** Derive the full state directory layout from the project root (and an optional team name). */
export function ordonPaths(root: string, teamName?: string): OrdonPaths {
	const resolved = resolveTeamName(root, teamName);
	const projectBase = projectOrdonRoot(root);
	const base = existingTeamDir(root, resolved) ?? join(projectBase, TEAMS_DIR, resolved);
	const locks = join(root, ORDON_LOCK_DIR, TEAMS_DIR, resolved);
	return {
		projectRoot: root,
		teamName: resolved,
		root: base,
		locks,
		projectConfig: join(projectBase, "config.json"),
		tmp: join(projectBase, "tmp"),
		agents: join(base, "agents"),
		team: join(base, "team.json"),
		members: join(base, "members"),
		departments: join(base, "departments"),
		tasks: join(base, "tasks.json"),
		assignedTasks: join(base, "assigned-tasks.json"),
		config: join(base, "config.json"),
		plan: join(base, "plan.md"),
		planDraft: join(base, "plan.draft.md"),
		board: join(base, "board.md"),
		boards: join(base, "boards"),
		facts: join(base, "facts.json"),
		logs: join(base, "logs"),
		metrics: join(base, "logs", "metrics.jsonl"),
		workflows: join(base, "workflows.json"),
		workflowHistory: join(base, "logs", "workflow-history.jsonl"),
		taskHistory: join(base, "logs", "task-history.jsonl"),
		memberProfiles: join(base, "member-profiles.json"),
		timeline: join(base, "logs", "timeline.jsonl"),
		tokenTrace: join(base, "logs", "token-trace.jsonl"),
		approval: join(base, "approval.json"),
		archive: join(base, "archive"),
	};
}

/** Return the new and legacy state roots for the given team (reused by worktree scanning and cleanup). */
export function teamStateDirs(root: string, teamName?: string): string[] {
	const resolved = resolveTeamName(root, teamName);
	return [join(root, ORDON_DIR, TEAMS_DIR, resolved), join(root, LEGACY_ORDON_DIR, TEAMS_DIR, resolved)];
}

/** Legacy flat log file in the active team root (`<paths.root>/<filename>`), used for backward-compatible reads of historical records. */
export function legacyLogFile(paths: Pick<OrdonPaths, "root">, filename: string): string {
	return join(paths.root, filename);
}

const ORDON_DIR_SEGMENTS = ORDON_DIR.split("/");
const TEAM_LOG_LOCK_FILES = new Set(["timeline.jsonl", "token-trace.jsonl"]);

/** Map a per-team log file under `.pi/ordon/` or legacy `.ordon/` to its permanent lock under `.pi/ordon-locks/`. */
function stateLogLockPath(resolvedTarget: string): string | undefined {
	const parts = resolvedTarget.split(sep);
	const fileIdx = parts.length - 1;
	if (fileIdx < 1 || !TEAM_LOG_LOCK_FILES.has(parts[fileIdx] ?? "")) return undefined;
	const logsIdx = fileIdx - 1;
	const teamIdx = logsIdx - 1;
	const teamsIdx = teamIdx - 1;
	if (teamsIdx < 1 || parts[logsIdx] !== "logs" || parts[teamsIdx] !== TEAMS_DIR) return undefined;
	const teamName = parts[teamIdx] ?? "";
	if (!teamName) return undefined;
	const isOrdonDirAt = (index: number): boolean =>
		index >= 0 &&
		index + ORDON_DIR_SEGMENTS.length <= parts.length &&
		ORDON_DIR_SEGMENTS.every((segment, offset) => parts[index + offset] === segment);
	let stateIdx: number;
	if (teamsIdx >= ORDON_DIR_SEGMENTS.length && isOrdonDirAt(teamsIdx - ORDON_DIR_SEGMENTS.length)) {
		stateIdx = teamsIdx - ORDON_DIR_SEGMENTS.length;
	} else if (teamsIdx >= 1 && parts[teamsIdx - 1] === LEGACY_ORDON_DIR) {
		stateIdx = teamsIdx - 1;
	} else {
		return undefined;
	}
	const rootDir = parts.slice(0, stateIdx).join(sep) || sep;
	return join(rootDir, ORDON_LOCK_DIR, TEAMS_DIR, teamName, "logs", `${parts[fileIdx]}.lock`);
}

/**
 * Lock file guarding a team log's read/write/compaction cycle. Logs inside `.pi/ordon/teams/<name>/logs/` (and the
 * legacy `.ordon/` equivalent) map to the permanent `.pi/ordon-locks/` tree, so `wipeOrdonState` /
 * `deleteTeamState` cannot unlink a lock file still held by a live writer. Custom paths outside the state tree keep
 * the sibling `<path>.lock`.
 */
export function logLockPath(targetPath: string): string {
	const resolvedTarget = resolve(targetPath);
	return stateLogLockPath(resolvedTarget) ?? `${resolvedTarget}.lock`;
}

/** Walk up to the nearest git repository root (local filesystem `.git` probe only, zero subprocess cost). */
export function findGitRoot(dir: string): string | undefined {
	let current = resolve(dir);
	while (true) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** Check the given team's layout before clearing state (subdirectory starts also scan leftovers under the git root), keeping pending-acceptance checkouts and the index needed to retry cleanup. */
export function worktreeArtifacts(root: string, teamName?: string): string[] {
	const artifacts: string[] = [];
	const seenDirs = new Set<string>();
	const roots = [resolve(root)];
	const gitRoot = findGitRoot(root);
	if (gitRoot && gitRoot !== roots[0]) roots.push(gitRoot);
	for (const baseRoot of roots) {
		for (const state of teamStateDirs(baseRoot, teamName)) {
			if (seenDirs.has(state)) continue;
			seenDirs.add(state);
			for (const folder of ["worktrees", "worktree-index"]) {
				const path = join(state, folder);
				const stat = lstatSync(path, { throwIfNoEntry: false });
				if (!stat) continue;
				if (!stat.isDirectory()) artifacts.push(path);
				else artifacts.push(...readdirSync(path).map((entry) => join(path, entry)));
			}
			const membersDir = join(state, "members");
			const membersStat = lstatSync(membersDir, { throwIfNoEntry: false });
			if (membersStat?.isDirectory()) {
				for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
					if (!memberEntry.isDirectory()) continue;
					const wtDir = join(membersDir, memberEntry.name, "worktrees");
					const wtStat = lstatSync(wtDir, { throwIfNoEntry: false });
					if (!wtStat) continue;
					if (!wtStat.isDirectory()) artifacts.push(wtDir);
					else artifacts.push(...readdirSync(wtDir).map((entry) => join(wtDir, entry)));
				}
			}
			const deptsDir = join(state, "departments");
			const deptsStat = lstatSync(deptsDir, { throwIfNoEntry: false });
			if (deptsStat?.isDirectory()) {
				for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
					if (!deptEntry.isDirectory()) continue;
					const deptDirPath = join(deptsDir, deptEntry.name);
					for (const child of readdirSync(deptDirPath)) {
						if (child === "worktree" || child.startsWith("worktree.claim")) {
							artifacts.push(join(deptDirPath, child));
						}
					}
				}
			}
		}
	}
	return artifacts;
}

/**
 * Clear the ordon state and logs of the given team (current team by default) without ever deleting project-level
 * config or other teams' data.
 *
 * - Default team `default`:
 *   - clears `.pi/ordon/teams/default/` (and legacy `.ordon/teams/default/`), keeping project-level `config.json`,
 *     `active-team` and other named teams;
 * - Named team `<name>`:
 *   - clears all files and logs inside `.pi/ordon/teams/<name>/` (keeps the empty team directory usable).
 */
export function wipeOrdonState(root: string, teamName?: string): { removed: string[] } {
	const resolved = resolveTeamName(root, teamName);
	const paths = ordonPaths(root, resolved);
	const result = withStateLock(paths, () => {
		// Capture the version watermark before the roster disappears: the stamp must dominate every revision any live
		// session may still be holding in memory, otherwise its `saveTeam()` would resurrect the wiped roster.
		const previousRevision = Math.max(rosterStampRevision(root, resolved), rosterRevisionOnDisk(root, resolved));
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Accept or drop the pending worktrees first:\n${worktrees.join("\n")}`);
		// Publish the version watermark *before* deleting the roster: the stamp lives at the project level (never inside
		// `teamStateDirs`), so a crash or a failed removal mid-wipe can no longer leave the old revision R as the only
		// watermark on disk while the roster is already gone — a live session's `saveTeam()` would then resurrect it.
		writeRosterStamp(root, resolved, previousRevision + 1);
		const removed: string[] = [];
		for (const dir of teamStateDirs(root, resolved)) {
			if (!existsSync(dir)) continue;
			if (resolved !== DEFAULT_TEAM && dir === paths.root) {
				for (const entry of readdirSync(dir)) {
					rmSync(join(dir, entry), { recursive: true, force: true });
				}
			} else {
					rmSync(dir, { recursive: true, force: true });
			}
			removed.push(dir);
		}
		// Advance the watermark once more after the roster is really gone: a session that called `loadTeam()` inside the
		// window between the first stamp write and the removal may hold the old roster promoted to R+1; this final stamp
		// keeps even that snapshot stale, so its `saveTeam()` cannot resurrect the wiped roster.
		writeRosterStamp(root, resolved, previousRevision + 2);
		// The team directory and `team.json` stay gone (existing contracts); only this project-level stamp remains, so
		// `loadTeam()` continues the empty roster from a revision newer than anything a pre-wipe session holds.
		return { removed };
	});
	// Reclaim the wiped team's per-member sandbox caches outside the SQLite state lock (atomic rename + async rm).
	reclaimTeamSandboxCache(root, resolved);
	return result;
}

/** Delete a named team directory entirely (refuses `default`; blocked while pending-acceptance worktrees exist). */
export function deleteTeamState(root: string, teamName: string): { removed: string[] } {
	const resolved = assertNamedTeam(teamName);
	const paths = ordonPaths(root, resolved);
	const removed = withStateLock(paths, () => {
		const previousRevision = Math.max(rosterStampRevision(root, resolved), rosterRevisionOnDisk(root, resolved));
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Team "${resolved}" has pending worktrees — accept or drop them first:\n${worktrees.join("\n")}`);
		// Capture the pointer before removing the team dir: `readActiveTeam` validates that the named team dir exists,
		// so reading it after `rmSync` would always fall back to default and leave a stale active-team file behind.
		const wasActive = readActiveTeam(root) === resolved;
		// Same watermark ordering as `wipeOrdonState`: publish the stamp before removing the roster so a crash or a
		// failed delete can never leave the old revision R behind as the only watermark on disk.
		writeRosterStamp(root, resolved, previousRevision + 1);
		const dirs: string[] = [];
		for (const dir of teamStateDirs(root, resolved)) {
			if (!existsSync(dir)) continue;
			rmSync(dir, { recursive: true, force: true });
			dirs.push(dir);
		}
		// Same second watermark pass as `wipeOrdonState`: a snapshot loaded inside the stamp-before-delete window must
		// stay stale relative to the final watermark.
		writeRosterStamp(root, resolved, previousRevision + 2);
		if (wasActive) {
			writeActiveTeam(root, DEFAULT_TEAM);
		}
		// Same version watermark as `wipeOrdonState`: the deleted team's roster may only come back empty, never from
		// a session that still holds the pre-delete snapshot.
		return dirs;
	});
	// The lock directory (`paths.locks`) is kept as a whole and neither read nor deleted here: the lifecycle of the
	// residency registry and per-tree/bypass locks belongs to `withWorktreeLockRegistry` and the worktree cleanup
	// entry; touching the lock directory when deleting a team would delete in-use locks and swap inodes into double-holding.
	reclaimTeamSandboxCache(root, resolved);
	return { removed };
}

/** Shared board path (same value as `OrdonPaths.board`, convenient to import on its own). */
export function boardFile(paths: OrdonPaths): string {
	return paths.board;
}

/** Directories handed to git (sessions/worktrees are ignored separately). */
export function trackedDirs(paths: OrdonPaths): string[] {
	return [paths.agents, paths.members];
}

/** Maximum length of the sanitized department prefix in a member directory name. */
const MAX_DEPT_DIR_CHARS = 24;
/** Maximum length of the sanitized role segment in a member directory name. */
const MAX_ROLE_DIR_CHARS = 16;
/** Maximum length of the sanitized codename segment in a member directory name. */
const MAX_CODENAME_DIR_CHARS = 24;
/** Maximum UTF-16 code-unit length of a generated member directory segment, shared with `isSafeMemberDirName` so generated names are always accepted. */
const MAX_MEMBER_DIR_CHARS = 128;
/** Maximum UTF-8 byte length of a single directory segment (Linux ext4/xfs/tmpfs filename component limit). */
const MAX_MEMBER_DIR_BYTES = 255;
/** Characters illegal or hostile in cross-platform directory segments (path separators, Windows reserved, ASCII control, whitespace). */
const UNSAFE_DIR_CHARS_REPLACE_RE = /[\s/\\:*?"<>|\u0000-\u001f\u007f]+/g;
const UNSAFE_DIR_CHARS_TEST_RE = /[\s/\\:*?"<>|\u0000-\u001f\u007f]/;

/** Optional role/department metadata included in newly allocated member folder names (`<department>-<role>-<codename>-<name>`). */
export interface MemberDirMeta {
	department?: string;
	role?: string;
}

/** Trim a string without splitting UTF-16 surrogate pairs or UTF-8 multi-byte sequences, enforcing both char and byte caps. */
function truncateMemberDirSegment(value: string, maxChars: number, maxBytes: number): string {
	if (maxChars <= 0 || maxBytes <= 0) return "";
	let out = "";
	let chars = 0;
	let bytes = 0;
	for (const ch of value) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (chars + ch.length > maxChars || bytes + chBytes > maxBytes) break;
		out += ch;
		chars += ch.length;
		bytes += chBytes;
	}
	return out.replace(/[.-]+$/g, "");
}

/** Sanitize a human-facing directory segment (department, role, or codename), preserving UTF-8 / CJK characters. */
function sanitizeMemberDirSegment(value: string | undefined, maxChars: number): string {
	if (typeof value !== "string") return "";
	const cleaned = value
		.trim()
		.replace(UNSAFE_DIR_CHARS_REPLACE_RE, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "";
	return truncateMemberDirSegment(cleaned, maxChars, MAX_MEMBER_DIR_BYTES);
}

/** Validate a single directory segment under `members/` (allows safe UTF-8 `<department>-<role>-<codename>-<name>` within filesystem char/byte caps while rejecting traversal, hidden dotfiles, whitespace and illegal chars). */
export function isSafeMemberDirName(dirName: string): boolean {
	if (!dirName || dirName.length > MAX_MEMBER_DIR_CHARS) return false;
	if (Buffer.byteLength(dirName, "utf8") > MAX_MEMBER_DIR_BYTES) return false;
	if (dirName === "." || dirName === ".." || dirName.startsWith(".")) return false;
	return !UNSAFE_DIR_CHARS_TEST_RE.test(dirName);
}

/**
 * Append `suffix` to a generated member-directory base, shortening the base so the segment stays within
 * `MAX_MEMBER_DIR_CHARS` and `MAX_MEMBER_DIR_BYTES`. A long combination must never produce a name that
 * `isSafeMemberDirName` refuses, or `memberSessionFile` and `memberDir` (status/notes/deliverables) would split apart.
 */
function capMemberDirSegment(base: string, suffix: string): string {
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	const maxBaseChars = MAX_MEMBER_DIR_CHARS - suffix.length;
	const maxBaseBytes = MAX_MEMBER_DIR_BYTES - suffixBytes;
	if (base.length <= maxBaseChars && Buffer.byteLength(base, "utf8") <= maxBaseBytes) return `${base}${suffix}`;
	return `${truncateMemberDirSegment(base, maxBaseChars, maxBaseBytes)}${suffix}`;
}

/**
 * Assemble `<department>-<role>-<codename>-<name><suffix>` within both UTF-16 char and UTF-8 byte limits,
 * preferentially trimming `department` and `codename` so the unique tail `<name><suffix>` stays intact.
 */
function buildMemberDirName(
	safeName: string,
	safeDept: string,
	safeRole: string,
	safeCodename: string,
	suffix: string,
): string {
	const joinWith = (dept: string, role: string, codename: string): string => {
		const parts: string[] = [];
		if (dept) parts.push(dept);
		if (role) parts.push(role);
		if (codename) parts.push(codename);
		parts.push(safeName);
		return `${parts.join("-")}${suffix}`;
	};
	const fits = (candidate: string): boolean =>
		candidate.length <= MAX_MEMBER_DIR_CHARS && Buffer.byteLength(candidate, "utf8") <= MAX_MEMBER_DIR_BYTES;

	const full = joinWith(safeDept, safeRole, safeCodename);
	if (fits(full)) return full;

	const tail = `${safeName}${suffix}`;
	if (!fits(tail)) return capMemberDirSegment(safeName, suffix);

	const roleUsed = safeRole && fits(joinWith("", safeRole, "")) ? safeRole : "";
	const core = joinWith("", roleUsed, "");
	const remChars = MAX_MEMBER_DIR_CHARS - core.length;
	const remBytes = MAX_MEMBER_DIR_BYTES - Buffer.byteLength(core, "utf8");

	let dept = safeDept;
	let codename = safeCodename;
	if (dept && codename) {
		// Reserve 2 hyphens (`dept-` and `codename-`); split remaining budget evenly, giving any surplus to the longer segment.
		const availChars = remChars - 2;
		const availBytes = remBytes - 2;
		if (availChars <= 0 || availBytes <= 0) {
			dept = "";
			codename = "";
		} else {
			const deptBytes = Buffer.byteLength(dept, "utf8");
			const codeBytes = Buffer.byteLength(codename, "utf8");
			const halfChars = Math.floor(availChars / 2);
			const halfBytes = Math.floor(availBytes / 2);
			let deptMaxChars = halfChars;
			let codeMaxChars = availChars - halfChars;
			if (dept.length < deptMaxChars) {
				codeMaxChars += deptMaxChars - dept.length;
				deptMaxChars = dept.length;
			} else if (codename.length < codeMaxChars) {
				deptMaxChars += codeMaxChars - codename.length;
				codeMaxChars = codename.length;
			}
			let deptMaxBytes = halfBytes;
			let codeMaxBytes = availBytes - halfBytes;
			if (deptBytes < deptMaxBytes) {
				codeMaxBytes += deptMaxBytes - deptBytes;
				deptMaxBytes = deptBytes;
			} else if (codeBytes < codeMaxBytes) {
				deptMaxBytes += codeMaxBytes - codeBytes;
				codeMaxBytes = codeBytes;
			}
			dept = truncateMemberDirSegment(dept, deptMaxChars, deptMaxBytes);
			codename = truncateMemberDirSegment(codename, codeMaxChars, codeMaxBytes);
		}
	} else if (dept) {
		dept = truncateMemberDirSegment(dept, remChars - 1, remBytes - 1);
	} else if (codename) {
		codename = truncateMemberDirSegment(codename, remChars - 1, remBytes - 1);
	}

	const candidate = joinWith(dept, roleUsed, codename);
	if (fits(candidate)) return candidate;
	return core;
}

function memberDirParts(name: string, codename?: string, meta?: MemberDirMeta) {
	const safeName = assertSafeName(name, "member name");
	const safeDept = sanitizeMemberDirSegment(meta?.department, MAX_DEPT_DIR_CHARS);
	const safeRole = sanitizeMemberDirSegment(meta?.role, MAX_ROLE_DIR_CHARS);
	const rawCodename = sanitizeMemberDirSegment(codename, MAX_CODENAME_DIR_CHARS);
	const safeCodename = rawCodename && rawCodename.toLowerCase() !== safeName.toLowerCase() ? rawCodename : "";
	return { safeName, safeDept, safeRole, safeCodename };
}

/**
 * Per-member folder name inside `members/`: uses `<department>-<role>-<codename>-<name>` (omitting empty department/role
 * and deduplicating codename when it matches `<name>` case-insensitively, e.g. `eng-worker-Ada-fix-two` or `worker-Ada-fix-two`
 * for Boss direct reports; low-level callers without roster metadata fall back to `<codename>-<name>` or `<name>`);
 * generation 2+ appends `-g<generation>` so same-name rehires get a fresh isolated directory without clobbering the previous person's session or deliverables.
 */
export function memberDirName(name: string, generation = 1, codename?: string, meta?: MemberDirMeta): string {
	const { safeName, safeDept, safeRole, safeCodename } = memberDirParts(name, codename, meta);
	return buildMemberDirName(safeName, safeDept, safeRole, safeCodename, generation > 1 ? `-g${generation}` : "");
}

interface RecordedMemberLookup {
	sessionFile?: string;
	codename?: string;
	meta?: MemberDirMeta;
	owners?: SessionOwners;
	contestedRecordedDirs?: ReadonlySet<string>;
}

/** Legacy "reports directly to boss" department aliases normalized by `migrateDirect()` during `loadTeam()`. */
const LEGACY_DIRECT_DEPARTMENTS = new Set(["general", "全局", "默认"]);

const MEMBER_ROLES = new Set(["manager", "worker", "reviewer", "explorer"]);

interface NormalizedRosterMember {
	name: string;
	codename: string;
	role: string;
	department: string;
	generation: number;
	sessionFile: string;
	hiredAt: string;
}

interface RawRoster {
	baseRoot: string;
	owners: SessionOwners;
	ordered: NormalizedRosterMember[];
	contestedRecordedDirs: Set<string>;
}

/** Parse `team.json` into a normalized `SessionOwners` view plus the ordered roster entries `normalizeSessionFiles` walks. */
function readRecordedRoster(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
): RawRoster | undefined {
	const baseRoot = paths.root ? resolve(paths.root) : dirname(resolve(paths.members));
	try {
		const teamText = readRegularFileSync(join(baseRoot, "team.json"));
		if (teamText === undefined) return undefined;
		const raw = JSON.parse(teamText) as {
			departments?: ReadonlyArray<{ name?: unknown }>;
			members?: Record<string, unknown>;
		};
		const departmentNames = Array.isArray(raw?.departments)
			? new Set(
					raw.departments
						.map((dept) => (dept && typeof dept === "object" && typeof dept.name === "string" ? dept.name.trim() : ""))
						.filter(Boolean),
				)
			: undefined;
		// Mirror `loadTeam`'s roster normalization without importing the team layer: `migrateDirect()` maps the
		// legacy default-department aliases to boss-direct, and `alignDepartments()` detaches members whose
		// department card is missing from the roster.
		const normalizeDepartment = (value: unknown): string => {
			const department = typeof value === "string" ? value.trim() : "";
			if (!department || LEGACY_DIRECT_DEPARTMENTS.has(department)) return "";
			return departmentNames === undefined || departmentNames.has(department) ? department : "";
		};
		// Mirror `checkMember` validity and role defaults so the roster view matches what `loadTeam` actually keeps:
		// missing role and legacy `role: "boss"` both become `worker`; invalid records are skipped entirely.
		const normalizeRosterMember = (key: string, value: unknown): NormalizedRosterMember | undefined => {
			if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
			const record = value as Record<string, unknown>;
			if (typeof record.name !== "string" || !record.name || record.name !== key) return undefined;
			try {
				assertSafeName(record.name, "member name");
			} catch {
				return undefined;
			}
			if (typeof record.codename !== "string" || !record.codename.trim()) return undefined;
			let role: string;
			let legacyRoleDefault = false;
			if (record.role === undefined) {
				role = "worker";
				legacyRoleDefault = true;
			} else if (record.role === "boss") {
				role = "worker";
				legacyRoleDefault = true;
			} else if (typeof record.role === "string" && MEMBER_ROLES.has(record.role)) {
				role = record.role;
			} else {
				return undefined;
			}
			let rawDepartment: string;
			if (typeof record.department === "string") rawDepartment = record.department.trim();
			else if (legacyRoleDefault) rawDepartment = "";
			else return undefined;
			const generation = record.generation === undefined ? 1 : record.generation;
			if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) return undefined;
			const department = normalizeDepartment(rawDepartment);
			return {
				name: record.name,
				codename: record.codename,
				role,
				department,
				generation,
				sessionFile: typeof record.sessionFile === "string" ? record.sessionFile : "",
				hiredAt: typeof record.hiredAt === "string" ? record.hiredAt : "",
			};
		};
		const buildOwners = (): SessionOwners | undefined => {
			if (!raw || typeof raw !== "object" || !raw.members || typeof raw.members !== "object" || Array.isArray(raw.members)) return undefined;
			const members: SessionOwners["members"] = Object.create(null) as SessionOwners["members"];
			for (const [key, value] of Object.entries(raw.members)) {
				const normalized = normalizeRosterMember(key, value);
				if (normalized) members[key] = normalized;
			}
			const rawRecord = raw as unknown as Record<string, unknown>;
			const numericMap = (field: "retired" | "tombstones"): Record<string, number> | undefined => {
				const value = rawRecord[field];
				if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
				const clean: Record<string, number> = Object.create(null) as Record<string, number>;
				for (const [key, entry] of Object.entries(value)) {
					if (typeof entry !== "number" || !Number.isFinite(entry)) continue;
					try {
						assertSafeName(key, "member name");
					} catch {
						continue;
					}
					clean[key] = entry;
				}
				return clean;
			};
			const retired = numericMap("retired");
			const tombstones = numericMap("tombstones");
			return {
				members,
				...(retired ? { retired } : {}),
				...(tombstones ? { tombstones } : {}),
			};
		};
		const owners = buildOwners();
		if (!owners) return undefined;
		const ordered: NormalizedRosterMember[] = [];
		for (const member of Object.values(owners.members)) ordered.push(member as NormalizedRosterMember);
		const contestedRecordedDirs = new Set<string>();
		const recordedClaimants = new Map<string, Set<string>>();
		const noteClaimant = (who: string, sessionFilePath: string | undefined): void => {
			const dir = recordedMemberDirName(sessionFilePath);
			if (!dir) return;
			let set = recordedClaimants.get(dir);
			if (!set) {
				set = new Set();
				recordedClaimants.set(dir, set);
			}
			set.add(who);
		};
		for (const member of ordered) noteClaimant(member.name, member.sessionFile);
		for (const [dir, claimants] of recordedClaimants) {
			if (claimants.size > 1) contestedRecordedDirs.add(dir);
		}
		return { baseRoot, owners, ordered, contestedRecordedDirs };
	} catch {
		// Roster absent or unreadable: fall back to deterministic `memberDirName(name, generation)`.
	}
	return undefined;
}

function findRecordedTarget(owners: SessionOwners, name: string, generation: number) {
	const active = Object.hasOwn(owners.members, name) ? owners.members[name] : undefined;
	if (active && (active.generation ?? 1) === generation) return active;
	return undefined;
}

function normalizeRecordedMember(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	rawRoster: RawRoster,
	name: string,
	generation: number,
	containment?: MembershipContainment,
): RecordedMemberLookup | undefined {
	const { baseRoot, owners, ordered, contestedRecordedDirs } = rawRoster;
	const target = findRecordedTarget(owners, name, generation);
	if (!target) return undefined;
	const ctx = containment ?? createMembershipContainment({ root: baseRoot, members: paths.members });
	// Mirror `normalizeSessionFiles` sequentially in place: each member's accepted recorded folder changes the
	// `SessionOwners` view seen by later members (and by collision checks), so a single pass over the raw roster
	// would reorder/duplicate canonical allocations compared with `loadTeam`.
	for (const member of ordered) {
		const memberGeneration = member.generation ?? 1;
		const recorded = member.sessionFile || undefined;
		const recordedDir = recordedMemberDirName(recorded);
		const contested = Boolean(recordedDir && contestedRecordedDirs.has(recordedDir));
		try {
			const legacy = legacySessionRecord({ root: baseRoot }, owners, member.name, memberGeneration, recorded);
			const nextSession = resolveMemberSessionFile(
				{ root: baseRoot, members: paths.members },
				owners,
				member.name,
				memberGeneration,
				legacy.kind === "legacy" || contested ? undefined : recorded,
				undefined,
				member.codename,
				{ department: member.department ?? "", role: member.role ?? "worker" },
				ctx,
			);
			member.sessionFile = nextSession;
		} catch {
			// Mirror `normalizeMemberSessionFile`: an unusable canonical path is marked unavailable (empty path).
			member.sessionFile = "";
		}
	}
	const toLookup = (member: SessionOwners["members"][string]): RecordedMemberLookup => ({
		...(member.sessionFile?.trim() ? { sessionFile: member.sessionFile } : {}),
		...(member.codename !== undefined ? { codename: member.codename } : {}),
		...(member.department !== undefined || member.role !== undefined
			? {
					meta: {
						...(member.department !== undefined ? { department: member.department } : {}),
						...(member.role !== undefined ? { role: member.role } : {}),
					},
				}
			: {}),
		owners,
		contestedRecordedDirs,
	});
	return toLookup(target);
}


function resolveRecordedDirInside(
	baseRoot: string,
	membersRoot: string,
	name: string,
	generation: number,
	candidate: string | undefined,
): { dir: string; dirName: string } | undefined {
	if (!candidate) return undefined;
	const parent = dirname(resolve(baseRoot, candidate));
	if (dirname(parent) !== membersRoot) return undefined;
	const dirName = basename(parent);
	if (!isSafeMemberDirName(dirName) && !isGeneratedMemberDirName(dirName, name, generation)) return undefined;
	return { dir: parent, dirName };
}

/**
 * Resolve the normal, conflict-free roster case without re-normalizing every member on each call: every entry already
 * sits in its own unique generated primary directory, and nothing can claim the target's directory once normalized.
 * Returns `undefined` whenever any edge condition applies so the caller falls back to full sequential normalization.
 */
function tryFastMemberDir(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	rawRoster: RawRoster,
	name: string,
	generation: number,
	recordedSessionFile: string | undefined,
	containment: MembershipContainment,
): string | undefined {
	const { baseRoot, owners, ordered } = rawRoster;
	const membersRoot = resolve(paths.members);
	const target = findRecordedTarget(owners, name, generation);
	if (!target) return undefined;
	const targetMeta =
		target.department || target.role ? { department: target.department, role: target.role } : undefined;
	const targetGeneration = target.generation ?? 1;
	const targetPrimary = memberDirName(target.name, targetGeneration, target.codename, targetMeta);
	if (recordedMemberDirName(target.sessionFile || undefined) !== targetPrimary) return undefined;
	// Fast path only for a normal no-conflict roster: every entry already sits in its own unique generated primary dir.
	const primaries = new Set<string>();
	for (const member of ordered) {
		const meta = member.department || member.role ? { department: member.department, role: member.role } : undefined;
		const primary = memberDirName(member.name, member.generation ?? 1, member.codename, meta);
		if (recordedMemberDirName(member.sessionFile || undefined) !== primary) return undefined;
		if (primaries.has(primary)) return undefined;
		primaries.add(primary);
	}
	const candidate = recordedSessionFile || target.sessionFile;
	if (!candidate) return undefined;
	const resolved = resolveRecordedDirInside(baseRoot, membersRoot, name, generation, candidate);
	if (!resolved || resolved.dirName !== targetPrimary) return undefined;
	if (!pathWithinMembersWith({ root: baseRoot, members: membersRoot }, candidate, containment)) return undefined;
	if (retiredDirOwnedBeforeHire(owners, name, targetPrimary, generation, target.codename, targetMeta)) return undefined;
	// Prove no other roster identity can claim this folder once its own recorded path is normalized: raw recorded dirs
	// are unique primaries, so only a canonical fallback/counter allocation could ever land on it.
	for (const member of ordered) {
		if (member.name === name) continue;
		const meta = member.department || member.role ? { department: member.department, role: member.role } : undefined;
		const { safeName, safeDept, safeRole, safeCodename } = memberDirParts(member.name, member.codename, meta);
		const build = (suffix: string) => buildMemberDirName(safeName, safeDept, safeRole, safeCodename, suffix);
		if (matchesGeneratedMemberDir(build, member.generation ?? 1, targetPrimary)) return undefined;
	}
	return resolved.dir;
}

interface ConflictFreeRosterCacheEntry {
	stamp: string;
	conflictFree: boolean;
	owners: SessionOwners;
	orderedParts: Array<{
		name: string;
		generation: number;
		safeName: string;
		safeDept: string;
		safeRole: string;
		safeCodename: string;
	}>;
	verifiedByMemberGen: Map<string, { targetPrimary: string; targetSessionFile: string } | null>;
}

const MAX_CONFLICT_FREE_ROSTER_CACHE = 16;
const conflictFreeRosterCache = new Map<string, ConflictFreeRosterCacheEntry>();

function regularTeamFileStamp(teamFile: string): string | undefined {
	try {
		const st = lstatSync(teamFile, { bigint: true });
		if (!st.isFile() || st.size <= 0n) return undefined;
		return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
	} catch {
		return undefined;
	}
}

function lookupCachedConflictFreePrimary(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	baseRoot: string,
	name: string,
	generation: number,
):
	| { hit: true; verified: { targetPrimary: string; targetSessionFile: string } }
	| { hit: false; rawRoster: RawRoster | undefined; rawRosterLoaded: boolean } {
	const teamFile = join(baseRoot, "team.json");
	const beforeStamp = regularTeamFileStamp(teamFile);
	if (beforeStamp === undefined) {
		conflictFreeRosterCache.delete(teamFile);
		return { hit: false, rawRoster: undefined, rawRosterLoaded: false };
	}
	let entry = conflictFreeRosterCache.get(teamFile);
	let loadedRawRoster: RawRoster | undefined;
	let hasLoadedRawRoster = false;
	if (!entry || entry.stamp !== beforeStamp) {
		loadedRawRoster = readRecordedRoster(paths);
		hasLoadedRawRoster = true;
		const afterStamp = regularTeamFileStamp(teamFile);
		if (!loadedRawRoster || afterStamp !== beforeStamp) {
			conflictFreeRosterCache.delete(teamFile);
			return { hit: false, rawRoster: loadedRawRoster, rawRosterLoaded: true };
		}
		const primaries = new Set<string>();
		const orderedParts: ConflictFreeRosterCacheEntry["orderedParts"] = [];
		let conflictFree = true;
		for (const member of loadedRawRoster.ordered) {
			const meta = member.department || member.role ? { department: member.department, role: member.role } : undefined;
			const memberGen = member.generation ?? 1;
			const primary = memberDirName(member.name, memberGen, member.codename, meta);
			if (recordedMemberDirName(member.sessionFile || undefined) !== primary || primaries.has(primary)) {
				conflictFree = false;
				break;
			}
			primaries.add(primary);
			const { safeName, safeDept, safeRole, safeCodename } = memberDirParts(member.name, member.codename, meta);
			orderedParts.push({
				name: member.name,
				generation: memberGen,
				safeName,
				safeDept,
				safeRole,
				safeCodename,
			});
		}
		entry = {
			stamp: beforeStamp,
			conflictFree,
			owners: loadedRawRoster.owners,
			orderedParts,
			verifiedByMemberGen: new Map(),
		};
		conflictFreeRosterCache.delete(teamFile);
		conflictFreeRosterCache.set(teamFile, entry);
		while (conflictFreeRosterCache.size > MAX_CONFLICT_FREE_ROSTER_CACHE) {
			const oldest = conflictFreeRosterCache.keys().next().value;
			if (oldest === undefined) break;
			conflictFreeRosterCache.delete(oldest);
		}
	}
	if (!entry.conflictFree) {
		return { hit: false, rawRoster: loadedRawRoster, rawRosterLoaded: hasLoadedRawRoster };
	}
	const cacheKey = `${name}\0${generation}`;
	if (!entry.verifiedByMemberGen.has(cacheKey)) {
		const target = findRecordedTarget(entry.owners, name, generation);
		let verified: { targetPrimary: string; targetSessionFile: string } | null = null;
		if (target) {
			const targetMeta =
				target.department || target.role ? { department: target.department, role: target.role } : undefined;
			const targetGen = target.generation ?? 1;
			const targetPrimary = memberDirName(target.name, targetGen, target.codename, targetMeta);
			if (
				recordedMemberDirName(target.sessionFile || undefined) === targetPrimary &&
				!retiredDirOwnedBeforeHire(entry.owners, name, targetPrimary, generation, target.codename, targetMeta)
			) {
				let claimedByOther = false;
				for (const other of entry.orderedParts) {
					if (other.name === name) continue;
					const build = (suffix: string) =>
						buildMemberDirName(other.safeName, other.safeDept, other.safeRole, other.safeCodename, suffix);
					if (matchesGeneratedMemberDir(build, other.generation, targetPrimary)) {
						claimedByOther = true;
						break;
					}
				}
				if (!claimedByOther && target.sessionFile) {
					verified = { targetPrimary, targetSessionFile: target.sessionFile };
				}
			}
		}
		entry.verifiedByMemberGen.set(cacheKey, verified);
	}
	const verified = entry.verifiedByMemberGen.get(cacheKey);
	if (!verified) {
		return { hit: false, rawRoster: loadedRawRoster, rawRosterLoaded: hasLoadedRawRoster };
	}
	return { hit: true, verified };
}

/** Per-member directory path (`members/<dir>`), honoring a recorded `sessionFile` directory (including `<codename>-<name>` and collision-disambiguated dirs) when supplied or persisted in `team.json`. */
export function memberDir(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	const baseRoot = paths.root ? resolve(paths.root) : dirname(resolve(paths.members));
	const membersRoot = resolve(paths.members);
	const containment = createMembershipContainment({ root: baseRoot, members: membersRoot });
	const resolveInside = (candidate: string | undefined): string | undefined =>
		resolveRecordedDirInside(baseRoot, membersRoot, name, generation, candidate)?.dir;
	const cachedFast = lookupCachedConflictFreePrimary(paths, baseRoot, name, generation);
	if (cachedFast.hit) {
		const candidate = recordedSessionFile || cachedFast.verified.targetSessionFile;
		const resolved = candidate ? resolveRecordedDirInside(baseRoot, membersRoot, name, generation, candidate) : undefined;
		if (
			resolved &&
			resolved.dirName === cachedFast.verified.targetPrimary &&
			pathWithinMembersWith({ root: baseRoot, members: membersRoot }, candidate, containment)
		) {
			if (!pathWithinMembersWith({ root: baseRoot, members: membersRoot }, resolved.dir, containment)) {
				throw new MemberPathEscapeError(name, resolved.dir, membersRoot, "member directory");
			}
			return resolved.dir;
		}
	}
	const rawRoster = !cachedFast.hit && cachedFast.rawRosterLoaded ? cachedFast.rawRoster : readRecordedRoster(paths);
	if (rawRoster) {
		const fastDir = tryFastMemberDir(paths, rawRoster, name, generation, recordedSessionFile, containment);
		if (fastDir !== undefined) {
			if (!pathWithinMembersWith({ root: baseRoot, members: membersRoot }, fastDir, containment)) {
				throw new MemberPathEscapeError(name, fastDir, membersRoot, "member directory");
			}
			return fastDir;
		}
	}
	const roster = rawRoster ? normalizeRecordedMember(paths, rawRoster, name, generation, containment) : undefined;
	const effectiveRecorded = (candidate: string | undefined): string | undefined => {
		if (!candidate || !roster?.owners) return candidate;
		const metadata = {
			recorded: candidate,
			codename: roster.codename,
			meta: roster.meta,
		};
		const recordedDir = recordedMemberDirName(candidate);
		const contested = Boolean(recordedDir && roster.contestedRecordedDirs?.has(recordedDir));
		return resolveMemberSessionFile(
			{ root: baseRoot, members: paths.members },
			roster.owners,
			name,
			generation,
			contested ? undefined : metadata.recorded,
			undefined,
			metadata.codename,
			metadata.meta,
			containment,
		);
	};
	const deriveMemberDirName = (): string => {
		if (roster?.owners) {
			try {
				// Match `memberSessionFile`'s canonical allocation: when the roster only records a legacy flat
				// `sessions/<name>.jsonl` (or no session path), derive `<dept>-<role>-<codename>-<name>` from the
				// member's roster metadata and collision state instead of falling back to the shadow `members/<name>`.
				return resolveUniqueMemberDirName(roster.owners, name, generation, roster.codename, roster.meta);
			} catch {
				// Malformed roster: fall through to metadata-only derivation.
			}
		}
		return memberDirName(name, generation, roster?.codename, roster?.meta);
	};
	let effectiveExplicit: string | undefined;
	try {
		effectiveExplicit = resolveInside(effectiveRecorded(recordedSessionFile));
	} catch {
		effectiveExplicit = resolveInside(recordedSessionFile);
	}
	const dir =
		effectiveExplicit ??
		resolveInside(roster?.sessionFile) ??
		join(paths.members, deriveMemberDirName());
	// Exit check: a `members/<dir>` (or `members/`) symlink pointing outside the members root must fail loudly here, because
	// every per-member artifact (status, notes, deliverables, worktrees) is derived from this directory.
	if (!pathWithinMembersWith({ root: baseRoot, members: membersRoot }, dir, containment)) {
		throw new MemberPathEscapeError(name, dir, membersRoot, "member directory");
	}
	return dir;
}

/**
 * Resolve a member's directory from a roster record: when `sessionFile` already lives directly under `members/<dir>/`,
 * honor that directory (preserving collision-disambiguated directories); otherwise derive from `(name, generation)`.
 */
export function memberDirOf(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	member: { name: string; generation?: number; sessionFile?: string },
): string {
	return memberDir(paths, member.name, member.generation ?? 1, member.sessionFile);
}

/** Member status file path (`members/<dir>/status.json`). */
export function statusFile(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return memberScopedPath(paths, name, join(memberDir(paths, name, generation, recordedSessionFile), "status.json"), "status file");
}

/** Member session file path in the per-member directory layout (`members/<dir>/session.jsonl`). */
export function canonicalSessionFile(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return join(memberDir(paths, name, generation, recordedSessionFile), "session.jsonl");
}

/** Member session file path (`members/<dir>/session.jsonl`). */
export function sessionFile(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return canonicalSessionFile(paths, name, generation, recordedSessionFile);
}

/** Legacy flat session stem: `sessions/<name>.jsonl` (generation 1) or `sessions/<name>.<generation>.jsonl` (2+). */
export function legacySessionStem(name: string, generation = 1): string {
	const safe = assertSafeName(name, "member name");
	return generation > 1 ? `${safe}.${generation}.jsonl` : `${safe}.jsonl`;
}

/** Legacy flat session file path (`sessions/<name>.jsonl` / `sessions/<name>.<generation>.jsonl`). */
export function legacySessionFile(paths: Pick<OrdonPaths, "root">, name: string, generation = 1): string {
	return join(resolve(paths.root), "sessions", legacySessionStem(name, generation));
}

/** Pre-refactor per-directory session file path (`sessions/<name>/<generation>.jsonl`). */
export function legacyDirectorySessionFile(paths: Pick<OrdonPaths, "root">, name: string, generation = 1): string {
	const safeGeneration = Math.max(1, Math.floor(generation));
	return join(resolve(paths.root), "sessions", assertSafeName(name, "member name"), `${safeGeneration}.jsonl`);
}

/**
 * Whether the flat stem belongs to a different identity.
 *
 * The flat stem is predictable from a name and generation, so a member literally named `<name>.<generation>` (generation 1)
 * produces the same file name as `<name>`'s generation 2+. Without a roster-level check the old file would be handed to
 * the wrong person.
 */
function sameNameIdentityExists(owners: SessionOwners, name: string, generation: number): boolean {
	if (generation <= 1) return false;
	const shadow = `${name}.${generation}`;
	if (owners.members[shadow]) return true;
	return owners.retired?.[shadow] !== undefined;
}

/** Whether a recorded path is the legacy flat shape (`sessions/<stem>`) without depending on the team root. */
function isLegacyFlatStem(filePath: string | undefined, stem: string): boolean {
	if (!filePath || basename(filePath) !== stem) return false;
	return basename(dirname(filePath)) === "sessions";
}

/** Whether any other active/retired identity naturally lands on (or already recorded) the legacy flat stem. */
function legacyFlatStemTaken(owners: SessionOwners, ownName: string, stem: string): boolean {
	for (const [key, member] of Object.entries(owners.members)) {
		if (key === ownName) continue;
		if (isLegacyFlatStem(member.sessionFile, stem)) return true;
		if (legacySessionStem(key, member.generation ?? 1) === stem) return true;
	}
	for (const [who, generation] of Object.entries(owners.retired ?? {})) {
		if (who === ownName) continue;
		if (legacySessionStem(who, generation) === stem) return true;
	}
	return false;
}

/** Whether the legacy flat session path provably belongs to this member (no same-name shadow identity, no other identity landing on the stem). */
export function legacySessionOwned(owners: SessionOwners, name: string, generation = 1): boolean {
	if (sameNameIdentityExists(owners, name, generation)) return false;
	return !legacyFlatStemTaken(owners, name, legacySessionStem(name, generation));
}

/** Whether an existing legacy session file really lives inside the team's `sessions` directory (no outside symlink anywhere). */
function legacySessionWithinTeam(paths: Pick<OrdonPaths, "root">, candidate: string): boolean {
	const teamRoot = resolve(paths.root);
	const sessionsDir = join(teamRoot, "sessions");
	if (!strictlyWithin(sessionsDir, candidate)) return false;
	let teamReal: string;
	let sessionsReal: string;
	let fileReal: string;
	try {
		teamReal = realpathSync.native(teamRoot);
		sessionsReal = realpathSync.native(sessionsDir);
		fileReal = realpathSync.native(candidate);
	} catch {
		return false;
	}
	if (!strictlyWithin(teamReal, sessionsReal)) return false;
	return strictlyWithin(sessionsReal, fileReal);
}

/** Classification of a roster-recorded legacy session path: adoptable / refused (ambiguous ownership) / refused (path escape) / not a legacy path. */
export type LegacySessionRecord =
	| { kind: "none" }
	| { kind: "legacy"; path: string }
	| { kind: "ambiguous"; path: string }
	| { kind: "unsafe"; path: string };

/**
 * Decide whether a roster-recorded session path is a legacy file that may be safely adopted into `members/<dir>/session.jsonl`.
 *
 * Only the two legacy shapes are recognised, only an existing file is considered, and adoption requires provable ownership
 * (ambiguous flat-stem collisions are refused). A path that resolves outside the team's `sessions` directory (through `..`
 * or a symlink) is refused, so no read or copy can escape the team's storage.
 */
export function legacySessionRecord(
	paths: Pick<OrdonPaths, "root">,
	owners: SessionOwners,
	name: string,
	generation: number,
	recorded: string | undefined,
): LegacySessionRecord {
	if (!recorded) return { kind: "none" };
	const candidate = resolve(paths.root, recorded);
	const flat = resolve(legacySessionFile(paths, name, generation));
	const directory = resolve(legacyDirectorySessionFile(paths, name, generation));
	if (candidate !== flat && candidate !== directory) return { kind: "none" };
	if (!existsSync(candidate)) return { kind: "none" };
	if (!legacySessionWithinTeam(paths, candidate)) return { kind: "unsafe", path: candidate };
	if (candidate === flat && !legacySessionOwned(owners, name, generation)) return { kind: "ambiguous", path: candidate };
	return { kind: "legacy", path: candidate };
}

/** Member isolated worktrees root (`members/<dir>/worktrees`). */
export function memberWorktreesDir(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return join(memberDir(paths, name, generation, recordedSessionFile), "worktrees");
}

/** Member isolated task worktree directory (`members/<dir>/worktrees/<taskId>`). */
export function memberWorktreePath(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	taskId: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return join(memberWorktreesDir(paths, name, generation, recordedSessionFile), assertSafeName(taskId, "task id"));
}

/** Member deliverables directory (`members/<dir>/deliverables`). */
export function memberDeliverablesDir(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return memberScopedPath(
		paths,
		name,
		join(memberDir(paths, name, generation, recordedSessionFile), "deliverables"),
		"deliverables directory",
	);
}

/** Versioned deliverable file path (`members/<dir>/deliverables/<taskId>.v<version>.md`). */
export function memberDeliverableFile(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	taskId: string,
	version: number,
	generation = 1,
	recordedSessionFile?: string,
): string {
	const safeVersion = Math.max(1, Math.floor(version));
	return memberScopedPath(
		paths,
		name,
		join(memberDeliverablesDir(paths, name, generation, recordedSessionFile), `${assertSafeName(taskId, "task id")}.v${safeVersion}.md`),
		"deliverable file",
	);
}

/** Department directory (`departments/<deptId>`). */
export function departmentDir(paths: Pick<OrdonPaths, "departments">, deptId: string): string {
	return join(paths.departments, assertSafeName(deptId, "department id"));
}

/** Department main-branch worktree directory (`departments/<deptId>/worktree`). */
export function departmentWorktreePath(paths: Pick<OrdonPaths, "departments">, deptId: string): string {
	return join(departmentDir(paths, deptId), "worktree");
}

/** Minimal roster view needed to decide per-member directory collisions (structural type, avoiding a project ↔ team circular dependency). */
export interface SessionOwners {
	members: Record<
		string,
		{ name: string; codename?: string; role?: string; department?: string; generation?: number; sessionFile?: string; hiredAt?: string }
	>;
	retired?: Record<string, number>;
	/** Fired name → firing time; with `hiredAt` it proves whether a replaying directory predates this member. */
	tombstones?: Record<string, number>;
}

/** The retired identity whose name-only (gen 1) or `<name>-g<N>` stem `dirName` spells, ignoring the caller itself. */
function retiredStemOwner(owners: SessionOwners, ownName: string, dirName: string): string | undefined {
	for (const [who, maxGen] of Object.entries(owners.retired ?? {})) {
		if (who === ownName) continue;
		const limit = Math.max(1, Math.floor(maxGen));
		if (!(limit >= 1)) continue;
		if (dirName === who || dirName.endsWith(`-${who}`)) return who;
		// Generations 2+ spell `<who>-g<N>`; read N from the directory suffix instead of expanding 1..maxGen.
		const marker = `${who}-g`;
		const at = dirName.lastIndexOf(marker);
		if (at === -1) continue;
		const prefix = dirName.slice(0, at);
		if (prefix !== "" && !prefix.endsWith("-")) continue;
		const suffix = dirName.slice(at + marker.length);
		if (!/^[1-9]\d*$/.test(suffix)) continue;
		const generation = Number(suffix);
		if (Number.isSafeInteger(generation) && generation >= 2 && generation <= limit) return who;
	}
	return undefined;
}

/** Whether `dirName` is `memberDirName(who, generation)` for some generation in `[1, maxGen]`, without iterating generations. */
function retiredDirNameMatchesGeneration(who: string, dirName: string, maxGen: number): boolean {
	const limit = Math.max(1, Math.floor(maxGen));
	if (!(limit >= 1)) return false;
	if (memberDirName(who, 1) === dirName) return true;
	const match = /-g(\d+)$/.exec(dirName);
	if (!match) return false;
	const generation = Number(match[1]);
	if (!Number.isSafeInteger(generation) || generation < 2 || generation > limit) return false;
	return memberDirName(who, generation) === dirName;
}

function retiredDirSuffixCollision(owners: SessionOwners, ownName: string, dirName: string): boolean {
	return retiredStemOwner(owners, ownName, dirName) !== undefined;
}

function matchesGeneratedMemberDir(
	build: (suffix: string) => string,
	generation: number,
	dirName: string,
): boolean {
	if (dirName === build(generation > 1 ? `-g${generation}` : "")) return true;
	const fallback = build(`--g${generation}`);
	if (dirName === fallback) return true;
	const counter = new RegExp(`--g${generation}-(\\d+)$`).exec(dirName);
	return counter !== null && build(`--g${generation}-${counter[1]}`) === dirName;
}

/**
 * Whether `dirName` is a directory this member's own identity generates: the current
 * `<department>-<role>-<codename>-<name>` layout, or the legacy pre-4-part `<codename>-<name>` layout.
 * A member whose own name ends in a retired name (`check-lin` as `Ada-check-lin` after `lin` retired) produces the
 * same trailing stem from its own identity, so matching the retired stem alone does not prove a retired identity ever
 * owned that folder. The legacy layout counts only when the member carries an explicit `<codename>` distinct from its
 * `<name>` after deduplication; a name-only directory (`B-C-a`, no surviving codename segment) is still left to the
 * retired identity it spells.
 */
function isOwnGeneratedMemberDirName(
	ownName: string,
	generation: number,
	codename: string | undefined,
	meta: MemberDirMeta | undefined,
	dirName: string,
): boolean {
	const { safeName, safeDept, safeRole, safeCodename } = memberDirParts(ownName, codename, meta);
	if (matchesGeneratedMemberDir((suffix) => buildMemberDirName(safeName, safeDept, safeRole, safeCodename, suffix), generation, dirName)) {
		return true;
	}
	const legacy = memberDirParts(ownName, codename, undefined);
	if (!legacy.safeCodename) return false;
	return matchesGeneratedMemberDir(
		(suffix) => buildMemberDirName(legacy.safeName, "", "", legacy.safeCodename, suffix),
		generation,
		dirName,
	);
}

/**
 * Whether a recorded directory can only belong to a retired identity. A matching sweep of retired stems is not enough:
 * a legitimate member whose own name merely ends with a retired name (e.g. `check-lin` after `lin` retired) keeps its
 * directory, and so does a member whose own generated directory (current 4-segment or legacy `<codename>-<name>`) merely
 * ends that way (`Ada-check-lin`); only a recorded directory the member does not generate itself, plus the explicit
 * roster record that the retired identity was tombstoned *before* this member was hired, proves the directory predates
 * the member.
 */
function retiredDirOwnedBeforeHire(
	owners: SessionOwners,
	ownName: string,
	dirName: string,
	generation: number,
	codename: string | undefined,
	meta: MemberDirMeta | undefined,
): boolean {
	const hiredAt = Date.parse(owners.members[ownName]?.hiredAt ?? "");
	if (!Number.isFinite(hiredAt)) return false;
	const retiredName = retiredStemOwner(owners, ownName, dirName);
	if (!retiredName) return false;
	const firedAt = owners.tombstones?.[retiredName];
	if (typeof firedAt !== "number" || firedAt >= hiredAt) return false;
	return !isOwnGeneratedMemberDirName(ownName, generation, codename, meta, dirName);
}

/** Extract the recorded per-member folder name when `sessionFile` already points at `members/<dir>/session.jsonl`. */
export function recordedMemberDirName(sessionFilePath: string | undefined): string | undefined {
	if (!sessionFilePath) return undefined;
	if (basename(sessionFilePath) !== "session.jsonl") return undefined;
	const dir = basename(dirname(sessionFilePath));
	if (!dir || dir === "members" || dir === "sessions") return undefined;
	return dir;
}

/**
 * Whether `dirName` is already claimed by another active or retired member identity.
 *
 * - `"recorded"` checks whether `ownName` may keep its already-pinned `recordedDir`: another member that already
 *   resides in its own distinct `recordedDir` (e.g. a newly hired 4-segment `eng-worker-Bob-a`) never claims
 *   synthetic legacy 2-segment or bare names (`Bob-a`, `a-g2`) and therefore never evicts an existing member's folder.
 * - `"allocate"` checks whether a newly allocated folder name is free against active/retired identities.
 */
function memberDirTakenByOther(
	owners: SessionOwners,
	ownName: string,
	dirName: string,
	mode: "allocate" | "recorded" = "allocate",
): boolean {
	const claims = (
		key: string,
		gen: number,
		codename: string | undefined,
		meta: MemberDirMeta | undefined,
		sessionFilePath: string | undefined,
	): boolean => {
		const recordedDir = recordedMemberDirName(sessionFilePath);
		if (recordedDir) {
			return recordedDir === dirName;
		}
		if (memberDirName(key, gen, codename, meta) === dirName) return true;
		if (mode === "allocate" && memberDirName(key, gen) === dirName) return true;
		return false;
	};
	for (const [key, member] of Object.entries(owners.members)) {
		if (key === ownName) continue;
		const gen = member.generation ?? 1;
		const meta = member.department || member.role ? { department: member.department, role: member.role } : undefined;
		if (claims(key, gen, member.codename, meta, member.sessionFile)) return true;
	}
	if (mode === "allocate") {
		for (const [who, maxGen] of Object.entries(owners.retired ?? {})) {
			if (who === ownName) continue;
			if (retiredDirNameMatchesGeneration(who, dirName, maxGen)) return true;
		}
	}
	return false;
}

/** Whether any other identity (active, retired) already claims `dirName` during fresh allocation. */
function memberDirTaken(owners: SessionOwners, ownName: string, dirName: string): boolean {
	return memberDirTakenByOther(owners, ownName, dirName, "allocate") || retiredDirSuffixCollision(owners, ownName, dirName);
}

/** Pick a collision-free per-member directory name inside `members/`. */
function resolveUniqueMemberDirName(
	owners: SessionOwners,
	name: string,
	generation: number,
	codename?: string,
	meta?: MemberDirMeta,
): string {
	const { safeName, safeDept, safeRole, safeCodename } = memberDirParts(name, codename, meta);
	const primary = buildMemberDirName(safeName, safeDept, safeRole, safeCodename, generation > 1 ? `-g${generation}` : "");
	if (!memberDirTaken(owners, name, primary)) return primary;
	const fallback = buildMemberDirName(safeName, safeDept, safeRole, safeCodename, `--g${generation}`);
	if (!memberDirTaken(owners, name, fallback)) return fallback;
	for (let suffix = 2; ; suffix += 1) {
		const candidate = buildMemberDirName(safeName, safeDept, safeRole, safeCodename, `--g${generation}-${suffix}`);
		if (!memberDirTaken(owners, name, candidate)) return candidate;
	}
}

/**
 * Whether an over-long directory name is still this member's own generated identity.
 *
 * Generated names are capped now, but directories created before the cap (for a very long `<codename>-<name>` combination)
 * remain on disk and are still recorded in the roster. Honoring only structurally own names keeps `memberSessionFile` and
 * `memberDir` (status/notes/deliverables) in the same directory without accepting arbitrary over-long recorded strings.
 */
function isGeneratedMemberDirName(dirName: string, name: string, generation: number): boolean {
	const candidates = [name, `${name}-g${generation}`, `${name}--g${generation}`];
	for (const own of candidates) {
		if (dirName === own || dirName.endsWith(`-${own}`)) return true;
	}
	// `resolveUniqueMemberDirName` may append a numeric counter to the `--g<N>` fallback only; a name that itself ends in digits
	// must never be read as a generation suffix (that would split an over-long gen-1 directory's session and status apart).
	const marker = `${name}--g${generation}-`;
	const at = dirName.lastIndexOf(marker);
	return at >= 0 && /^\d+$/.test(dirName.slice(at + marker.length));
}

/** Whether a resolved session path is strictly inside a directory (equal to the directory itself is not inside). */
function strictlyWithin(root: string, candidate: string): boolean {
	if (candidate === root) return false;
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Resolve the nearest existing ancestor; undefined when the chain cannot be inspected or an existing component is unresolvable (e.g. a dangling symlink). */
function realPathOfExistingAncestor(candidate: string): string | undefined {
	let probe = candidate;
	while (true) {
		try {
			return realpathSync.native(probe);
		} catch (error) {
			const code = (error as { code?: string }).code;
			// `ENOTDIR` means an ancestor is a plain file (e.g. a deliverables directory blocked on purpose): climb past it
			// exactly like a missing leaf so the containment check can still judge the nearest existing ancestor.
			if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
			// An existing component whose target is missing is a dangling symlink: do not climb past it, because the
			// eventual target may appear outside the members root.
			try {
				lstatSync(probe);
				return undefined;
			} catch (lstatError) {
				const lstatCode = (lstatError as { code?: string }).code;
				if (lstatCode !== "ENOENT" && lstatCode !== "ENOTDIR") return undefined;
			}
			const parent = dirname(probe);
			if (parent === probe) return undefined;
			probe = parent;
		}
	}
}

/**
 * Whether a path resolves strictly inside the team's `members` root (absolute or root-relative values are accepted).
 *
 * The check is lexical first (`..` escapes rejected even when missing), then realpath-verified against both the team root
 * and the `members` root, rejecting any outside symlink or dangling intermediate symlink.
 */
type MembershipRealRoots =
	| { kind: "resolved"; membersReal: string; teamReal: string }
	| { kind: "membersMissingUsable" }
	| { kind: "unusable" };

interface MembershipContainment {
	root: string;
	membersRoot: string;
	realRoots?: MembershipRealRoots;
}

function createMembershipContainment(paths: Pick<OrdonPaths, "root" | "members">): MembershipContainment {
	return { root: resolve(paths.root), membersRoot: resolve(paths.members) };
}

function membershipRealRoots(containment: MembershipContainment): MembershipRealRoots {
	if (containment.realRoots !== undefined) return containment.realRoots;
	let membersReal: string;
	try {
		membersReal = realpathSync.native(containment.membersRoot);
	} catch (error) {
		const code = (error as { code?: string }).code;
		const result: MembershipRealRoots =
			code === "ENOENT"
				? realPathOfExistingAncestor(containment.membersRoot) !== undefined
					? { kind: "membersMissingUsable" }
					: { kind: "unusable" }
				: { kind: "unusable" };
		containment.realRoots = result;
		return result;
	}
	let teamReal: string;
	try {
		teamReal = realpathSync.native(containment.root);
	} catch {
		const result: MembershipRealRoots = { kind: "unusable" };
		containment.realRoots = result;
		return result;
	}
	const result: MembershipRealRoots = strictlyWithin(teamReal, membersReal)
		? { kind: "resolved", membersReal, teamReal }
		: { kind: "unusable" };
	containment.realRoots = result;
	return result;
}

function pathWithinMembersWith(
	paths: Pick<OrdonPaths, "root" | "members">,
	recorded: string,
	containment?: MembershipContainment,
): boolean {
	const ctx = containment ?? createMembershipContainment(paths);
	const candidate = resolve(ctx.root, recorded);
	if (!strictlyWithin(ctx.membersRoot, candidate)) return false;
	const roots = membershipRealRoots(ctx);
	if (roots.kind === "membersMissingUsable") return true;
	if (roots.kind === "unusable") return false;
	const membersReal = roots.membersReal;
	let leafExists = false;
	try {
		lstatSync(candidate);
		leafExists = true;
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") return false;
	}
	if (!leafExists) {
		const ancestor = realPathOfExistingAncestor(candidate);
		return ancestor !== undefined && (ancestor === membersReal || strictlyWithin(membersReal, ancestor));
	}
	try {
		const candidateReal = realpathSync.native(candidate);
		return candidateReal !== membersReal && strictlyWithin(membersReal, candidateReal);
	} catch {
		return false;
	}
}

function pathWithinMembers(paths: Pick<OrdonPaths, "root" | "members">, recorded: string): boolean {
	return pathWithinMembersWith(paths, recorded);
}

/** Whether a path resolves strictly inside the team's `members` root (absolute or root-relative, lexical + realpath; see `pathWithinMembers`). */
export function memberPathInside(paths: Pick<OrdonPaths, "root" | "members">, candidate: string): boolean {
	return pathWithinMembers(paths, candidate);
}

/** One recorded or default session path resolves outside the team's `members` root, so it must never be opened. */
export class SessionFileEscapeError extends Error {
	readonly member: string;
	readonly file: string;
	readonly sessionsRoot: string;
	constructor(member: string, file: string, sessionsRoot: string) {
		super(
			`session file ${JSON.stringify(file)} for member "${member}" resolves outside the team's members root ${JSON.stringify(sessionsRoot)}; refusing to read or write it (fix the roster record or the members directory)`,
		);
		this.name = "SessionFileEscapeError";
		this.member = member;
		this.file = file;
		this.sessionsRoot = sessionsRoot;
	}
}

/** One member-scoped state file (status, notes, deliverables) resolves outside the team's `members` root, so it must never be opened. */
export class MemberPathEscapeError extends Error {
	readonly member: string;
	readonly file: string;
	readonly membersRoot: string;
	constructor(member: string, file: string, membersRoot: string, what: string) {
		super(
			`${what} ${JSON.stringify(file)} for member "${member}" resolves outside the team's members root ${JSON.stringify(membersRoot)}; refusing to read or write it (fix the members directory)`,
		);
		this.name = "MemberPathEscapeError";
		this.member = member;
		this.file = file;
		this.membersRoot = membersRoot;
	}
}

/**
 * Refuse a member-scoped state file (status, notes, deliverables) that resolves outside `members/` through `..` or an outside/dangling symlink.
 *
 * Session files already validate their full recorded path; the other per-member artifacts are always derived from
 * `members/<dir>`, but `members/<dir>` (or `members/` itself, or a leaf file) being an outside symlink would still let a
 * read or write land outside the team's storage.
 */
function memberScopedPath(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	member: string,
	candidate: string,
	what: string,
): string {
	const root = paths.root ? resolve(paths.root) : dirname(resolve(paths.members));
	const members = resolve(paths.members);
	if (!pathWithinMembers({ root, members }, candidate)) {
		throw new MemberPathEscapeError(member, candidate, members, what);
	}
	return candidate;
}

/**
 * Resolve a member's session file inside `members/<dir>/session.jsonl` with full containment and collision checks.
 *
 * - A recorded path strictly inside `members/` is preserved (normalized to an absolute path).
 * - A recorded path escaping `members/` (or traversing a symlink outside it) emits a warning and falls back to the canonical per-member path.
 * - If even the canonical fallback resolves outside `members/` (e.g. `members/` or `members/<dir>` is an outside symlink), throws `SessionFileEscapeError`.
 */
export function memberSessionFile(
	paths: Pick<OrdonPaths, "root" | "members">,
	owners: SessionOwners,
	name: string,
	generation = 1,
	recorded?: string,
	warnings?: string[],
	codename?: string,
	meta?: MemberDirMeta,
): string {
	return resolveMemberSessionFile(paths, owners, name, generation, recorded, warnings, codename, meta);
}

function resolveMemberSessionFile(
	paths: Pick<OrdonPaths, "root" | "members">,
	owners: SessionOwners,
	name: string,
	generation: number,
	recorded: string | undefined,
	warnings: string[] | undefined,
	codename: string | undefined,
	meta: MemberDirMeta | undefined,
	containment?: MembershipContainment,
): string {
	const ownerRec = owners.members[name];
	const effectiveCodename = codename ?? ownerRec?.codename;
	const effectiveMeta: MemberDirMeta | undefined =
		meta !== undefined
			? meta
			: ownerRec?.department || ownerRec?.role
				? { department: ownerRec.department, role: ownerRec.role }
				: undefined;
	const dirName = resolveUniqueMemberDirName(owners, name, generation, effectiveCodename, effectiveMeta);
	const canonical = join(paths.members, dirName, "session.jsonl");
	const ctx = containment ?? createMembershipContainment(paths);
	let chosen = canonical;
	let chosenVerified = false;
	if (recorded && !pathWithinMembersWith(paths, recorded, ctx)) {
		warnings?.push(
			`roster member "${name}": sessionFile ${JSON.stringify(recorded)} escapes the members root; using the canonical path ${canonical}`,
		);
	} else if (recorded) {
		const resolvedRecorded = resolve(paths.root, recorded);
		const recordedDir = basename(dirname(resolvedRecorded));
		if (retiredDirOwnedBeforeHire(owners, name, recordedDir, generation, effectiveCodename, effectiveMeta)) {
			// A roster written before the retirement check existed may already point a new member at a retired identity's
			// directory (the same string only by coincidence): the tombstone proves the directory predates this member, so
			// their old session and deliverables stay where they are instead of silently becoming this member's history.
			warnings?.push(
				`roster member "${name}": sessionFile ${JSON.stringify(recorded)} matches a retired identity's directory and is not provably owned; using the canonical path ${canonical}`,
			);
		} else if (!memberDirTakenByOther(owners, name, recordedDir, "recorded")) {
			chosen = resolvedRecorded;
			chosenVerified = true;
		}
	}
	if (!chosenVerified && !pathWithinMembersWith(paths, chosen, ctx)) {
		throw new SessionFileEscapeError(name, chosen, resolve(paths.members));
	}
	return chosen;
}

/** Task report / deliverable file path (`members/<dir>/deliverables/<taskId>.md`, or `<teamRoot>/deliverables/<taskId>.md` for boss/unassigned). */
export function reportFile(
	paths: Pick<OrdonPaths, "root" | "members">,
	taskId: string,
	owner?: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	if (owner && owner !== "boss") {
		return memberScopedPath(
			paths,
			owner,
			join(memberDeliverablesDir(paths, owner, generation, recordedSessionFile), `${taskId}.md`),
			"report file",
		);
	}
	return join(paths.root, "deliverables", `${taskId}.md`);
}

/**
 * Report path for **read/derivation** call sites (settlement checks, department lookup, archives, delivery pointers).
 *
 * A member directory that escapes `members/` yields `undefined` instead of throwing: the read side degrades (skips the row,
 * falls back to the team-level file, or answers "cannot prove settled") so one broken member cannot abort startup or a
 * dispatch, exactly like status/notes/report reads. The **write** side must keep calling `reportFile` directly: registering a
 * task row for an escaped member still refuses the ledger write.
 */
export function reportFileIfInside(
	paths: Pick<OrdonPaths, "root" | "members">,
	taskId: string,
	owner?: string,
	generation = 1,
	recordedSessionFile?: string,
): string | undefined {
	try {
		return reportFile(paths, taskId, owner, generation, recordedSessionFile);
	} catch (error) {
		if (error instanceof MemberPathEscapeError || error instanceof SessionFileEscapeError) return undefined;
		throw error;
	}
}

/** Member handover note path (`members/<dir>/notes.md`). */
export function notesFile(
	paths: Pick<OrdonPaths, "members"> & Partial<Pick<OrdonPaths, "root">>,
	name: string,
	generation = 1,
	recordedSessionFile?: string,
): string {
	return memberScopedPath(paths, name, join(memberDir(paths, name, generation, recordedSessionFile), "notes.md"), "notes file");
}

/** Fallback on-disk path for over-long task bodies (derived from the current team state directory; the default team and named teams are independent). */
export function taskBodyFile(paths: Pick<OrdonPaths, "root">, taskId: string): string {
	return join(paths.root, "tasks", `${taskId}.md`);
}

/**
 * Task body path shown in the status block (only used for the "full text: read ..." pointer).
 *
 * Always derived from the current team state directory (the default team, named teams and the legacy `.ordon/`
 * layout are independent), and **the pointer is returned only when the file really exists**: otherwise the caller
 * keeps only `get_task` and never falls back to the ledger's original `taskFile` value — a default-team relative
 * or absolute path recorded in an old ledger would point to a same-numbered body in another team, and a `read`
 * aimed at the wrong body is more dangerous than no pointer at all.
 * Legacy layouts need no rescue from ledger values: `ordonPaths` already derives them from `.ordon`/`.pi/ordon`
 * and the team name.
 */
export function taskBodyHint(
	paths: Pick<OrdonPaths, "root">,
	taskId: string,
	expected?: string,
): string | undefined {
	// Non-blocking read: a FIFO/special file at the task body path reads as "no pointer" instead of hanging the caller.
	const body = readRegularFileSync(taskBodyFile(paths, taskId));
	if (body === undefined) return undefined;
	if (expected === undefined) return taskBodyFile(paths, taskId);
	// The ledger is the contract authority: the body file must match the ledger byte for byte to be worth pointing at.
	// When crash/failure compensation leaves an older file in place, the read pointer must fall back to get_task rather
	// than let the member read the wrong contract.
	return body === expected ? taskBodyFile(paths, taskId) : undefined;
}

/** Role prompt path. */
export function agentFile(paths: OrdonPaths, name: string): string {
	return join(paths.agents, `${name}.md`);
}

/**
 * Department-level board file path in the active team root (`.pi/ordon/teams/<name>/boards/<dept>.md`).
 * Readable characters such as Chinese are kept; only `%` and cross-platform illegal path characters get reversible
 * percent-encoding, ruling out path traversal and collisions.
 */
export function departmentBoardFile(paths: Pick<OrdonPaths, "boards">, department: string): string {
	const name = department.trim();
	if (!name) throw new Error("invalid department name: empty");
	let encoded = name.replace(/[%/\\:*?"<>|\x00-\x1f]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
	if (encoded === "." || encoded === "..") {
		encoded = encoded.replace(/\./g, "%2E");
	} else {
		if (encoded.startsWith(".")) encoded = `%2E${encoded.slice(1)}`;
		if (encoded.endsWith(".") || encoded.endsWith(" ")) {
			const last = encoded.charCodeAt(encoded.length - 1).toString(16).toUpperCase().padStart(2, "0");
			encoded = `${encoded.slice(0, -1)}%${last}`;
		}
	}
	return join(paths.boards, `${encoded}.md`);
}

/** Team paused-state file path (`.pi/ordon/.../pause-state.json`). */
export function pauseStateFile(paths: Pick<OrdonPaths, "root">): string {
	return join(paths.root, PAUSE_STATE_FILE);
}

/** Boss pending-delivery buffer file path (`.pi/ordon/.../boss-buffer.json`). */
export function bossBufferFile(paths: Pick<OrdonPaths, "root">): string {
	return join(paths.root, "boss-buffer.json");
}

/** Max length of the session id in the owner file name (characters, not bytes). */
const OWNER_SESSION_MAX_CHARS = 120;

/** Truncate safely at a `%XX` escape boundary: never split `%` from its two hex digits. */
function sliceAtEscapeBoundary(encoded: string, maxChars: number): string {
	let end = Math.min(encoded.length, Math.max(0, maxChars));
	const percent = encoded.lastIndexOf("%", end - 1);
	if (percent >= 0 && end - percent < 3) end = percent;
	return encoded.slice(0, end);
}

/**
 * Session-specific boss pending-delivery buffer file: a non-reload shutdown persists by original session and only
 * replays when the original session matches (same protocol, ownership differs only).
 *
 * Short sessionIds keep the exact legacy file name; when the encoding exceeds 120 characters, first truncate at a
 * `%XX` boundary then append a short `sha256(sessionId)` hash — this never cuts a multi-byte escape sequence in half,
 * and sessions sharing the first 120 characters cannot collide onto one owner file (which would let session B replay
 * session A's pending content).
 */
export function bossBufferOwnerFile(paths: Pick<OrdonPaths, "root">, sessionId: string): string {
	const encoded = encodeURIComponent(sessionId);
	if (encoded.length <= OWNER_SESSION_MAX_CHARS) {
		return join(paths.root, `boss-buffer.owner-${encoded}.json`);
	}
	const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	const prefix = sliceAtEscapeBoundary(encoded, OWNER_SESSION_MAX_CHARS - digest.length - 1);
	return join(paths.root, `boss-buffer.owner-${prefix}-${digest}.json`);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Thrown by `assertSafeName`; callers that turn a rejected name into a user-facing card should check this type, not the message text. */
export class InvalidNameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidNameError";
	}
}

/** Validate member/task names to prevent path traversal. */
export function assertSafeName(name: string, what = "name"): string {
	if (!NAME_RE.test(name)) {
		throw new InvalidNameError(`invalid ${what}: ${JSON.stringify(name)} (allowed: A-Z a-z 0-9 . _ -)`);
	}
	return name;
}
