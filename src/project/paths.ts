import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";
import { withStateLock } from "./lock.js";

/**
 * Root directory of steward state.
 *
 * It lives in `.pi/steward` rather than `.steward` at the repo root: pi keeps its own project-level data
 * under `.pi/` (goals, subagent artifacts…), and steward is the same kind of thing; putting it at the repo
 * root is just noise.
 */
export const STEWARD_DIR = ".pi/steward";
/** Legacy location: old projects already have `.steward/`; reads check the new location first, then the legacy one. */
export const LEGACY_STEWARD_DIR = ".steward";
export const STEWARD_LOCK_DIR = ".pi/steward-locks";
/** Default team name (with no name chosen, state lives in `.pi/steward/teams/default/`). */
export const DEFAULT_TEAM = "default";
/** Team root directory name (all teams live under `.pi/steward/teams/<name>/`, the default team under `teams/default/`). */
export const TEAMS_DIR = "teams";
/** Name of the project's default active-team pointer file (`.pi/steward/active-team`). */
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
 * User-level global config file path (defaults to `~/.pi/steward/config.json`).
 * The env var `PI_STEWARD_GLOBAL_CONFIG` can override it; empty or `"none"` disables global config (used for test isolation).
 */
export function globalConfigPath(): string | undefined {
	const override = process.env.PI_STEWARD_GLOBAL_CONFIG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), STEWARD_DIR, "config.json");
}

/**
 * Layout inside the state directory.
 *
 * Every path derives from the root, so no string concatenation is scattered around.
 */
export interface StewardPaths {
	/** Project directory, so the roster can record the project root. */
	projectRoot: string;
	/** Current team name (defaults to `"default"`, i.e. `.pi/steward/teams/<name>/`). */
	teamName: string;
	/** State directory root (all teams under `.pi/steward/teams/<name>`, the default team under `.pi/steward/teams/default`). */
	root: string;
	/** Cross-process lock files, kept when state is cleared (all teams isolated under `.pi/steward-locks/teams/<name>`). */
	locks: string;
	/** Project-shared config file (`.pi/steward/config.json`, backing the three-layer config inheritance). */
	projectConfig: string;
	/** Project-shared tmp directory (`.pi/steward/tmp/`; boss and members drop temp logs/verification artifacts there, swept by TTL, and `/steward clear --tmp` empties it manually). */
	tmp: string;
	/** Role prompts, human-editable */
	agents: string;
	/** Roster: departments + members tables */
	team: string;
	/** One state file per member */
	status: string;
	/** One report per task */
	reports: string;
	/** Unfinished tasks stored per front-end session. */
	tasks: string;
	/** Ledger of all unclosed tasks (including pending_review, kept across restarts until finish_task closes them) */
	assignedTasks: string;
	/** One handover note per member (written by boss) */
	notes: string;
	/** Role session transcripts, not tracked by git */
	sessions: string;
	/** Optional config override */
	config: string;
	/** Confirmed staffing plan (human-readable markdown) */
	plan: string;
	/** Unconfirmed draft body (read by `/steward plan` and the approval dialog's "view full text"). */
	planDraft: string;
	/** Root shared board: boss writes global goals/constraints/baselines */
	board: string;
	/** Department-level shared board directory (`.pi/steward/boards/<dept>.md`) */
	boards: string;
	/** Compact facts auto-shared by finished tasks (read-only across members within the same task) */
	facts: string;
	/** Runtime log directory (`.pi/steward/logs/`) */
	logs: string;
	/** Task-level collaboration metrics (JSONL, one line appended per settled task) */
	metrics: string;
	/** Ledger of closed/stopped task history (JSONL, kept across restarts) */
	taskHistory: string;
	/** `/steward view` collaboration message timeline (JSONL, kept across restarts) */
	timeline: string;
	/** Turn-level token trace log (JSONL, one line per model round trip) */
	tokenTrace: string;
	/** Hire approval requests waiting for the user (used for the first team build; kept across sessions and restarts) */
	approval: string;
	/** Archive of suspensions (fire/department dissolution): pending handover content and recall deadlines live here */
	archive: string;
}

/**
 * Project-level steward root (without a team subdirectory): holds **project-level** files such as `teams/`,
 * `active-team` and `config.json`. The new location `.pi/steward` wins; when the new location has no project-level
 * state yet but the legacy `.steward/teams/` exists, keep reading the legacy directory.
 */
export function projectStewardRoot(root: string): string {
	const next = join(root, STEWARD_DIR);
	const legacy = join(root, LEGACY_STEWARD_DIR);
	if (!existsSync(next)) return existsSync(legacy) ? legacy : next;
	const hasNextState =
		existsSync(join(next, TEAMS_DIR)) ||
		existsSync(join(next, ACTIVE_TEAM_FILE)) ||
		existsSync(join(next, "config.json"));
	return !hasNextState && existsSync(join(legacy, TEAMS_DIR)) ? legacy : next;
}

/**
 * Existing team state directory for the given team (including `default`): new `.pi/steward/teams/<name>` first,
 * legacy `.steward/teams/<name>` as fallback. If new `teams/default` is an empty shell (no `team.json`) while
 * legacy `teams/default/team.json` exists, prefer the legacy location.
 */
function existingTeamDir(root: string, teamName: string): string | undefined {
	const nextDir = join(root, STEWARD_DIR, TEAMS_DIR, teamName);
	const legacyDir = join(root, LEGACY_STEWARD_DIR, TEAMS_DIR, teamName);
	if (teamName === DEFAULT_TEAM) {
		if (existsSync(join(nextDir, "team.json"))) return nextDir;
		if (existsSync(join(legacyDir, "team.json"))) return legacyDir;
	}
	if (existsSync(nextDir)) return nextDir;
	if (existsSync(legacyDir)) return legacyDir;
	return undefined;
}

/**
 * State directory root for the default team `default`: always `.pi/steward/teams/default` (no longer flat under `.pi/steward/`).
 */
export function defaultTeamRoot(root: string): string {
	return existingTeamDir(root, DEFAULT_TEAM) ?? join(projectStewardRoot(root), TEAMS_DIR, DEFAULT_TEAM);
}

/** Look up an existing named team directory (new location first, legacy fallback). */
function namedTeamDir(root: string, teamName: string): string | undefined {
	return existingTeamDir(root, teamName);
}

/** Project-level shared tmp directory path (`.pi/steward/tmp`). */
export function projectTmpDir(root: string): string {
	return join(projectStewardRoot(root), "tmp");
}

/** Directory holding the per-team roster version stamps, at the project level (`.pi/steward/roster-version/`). */
const ROSTER_VERSION_DIR = "roster-version";

/**
 * Path of the monotonic roster version stamp of a team: `{ "revision": n, "clearedAt": iso }`.
 *
 * It lives at the **project level** (next to `config.json`), never inside the team state directory, so `wipeStewardState` /
 * `deleteTeamState` can remove the roster (`team.json`) without losing the version watermark: a session that took its roster
 * snapshot before the wipe must never write that snapshot back (the stamp makes its revision older than an empty roster's).
 */
export function rosterStampFile(root: string, teamName?: string): string {
	return join(projectStewardRoot(root), ROSTER_VERSION_DIR, `${normalizeTeamName(teamName)}.json`);
}

/** Read a JSON document's `revision` field as a sane non-negative number (anything else counts as 0). */
function revisionOf(raw: unknown): number {
	if (typeof raw !== "object" || raw === null) return 0;
	const revision = (raw as { revision?: unknown }).revision;
	return typeof revision === "number" && Number.isFinite(revision) && revision > 0 ? revision : 0;
}

/** Highest roster revision this team ever reached, as recorded by a wipe/delete; a missing or corrupt stamp reads as 0 and never throws. */
export function rosterStampRevision(root: string, teamName?: string): number {
	try {
		return revisionOf(JSON.parse(readFileSync(rosterStampFile(root, teamName), "utf8")));
	} catch {
		return 0;
	}
}

/** Highest revision written into any on-disk `team.json` of this team (tolerant: a missing or corrupt roster only contributes 0). */
function rosterRevisionOnDisk(root: string, teamName: string): number {
	let max = 0;
	for (const dir of teamStateDirs(root, teamName)) {
		try {
			const revision = revisionOf(JSON.parse(readFileSync(join(dir, "team.json"), "utf8")));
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

/** Project default active-team pointer file path (`.pi/steward/active-team`). */
export function activeTeamFile(root: string): string {
	return join(projectStewardRoot(root), ACTIVE_TEAM_FILE);
}

/** Read the project's persisted default active team (silently falls back to `"default"` when the file is corrupt or points to a missing team). */
export function readActiveTeam(root: string): string {
	const file = activeTeamFile(root);
	if (!existsSync(file)) return DEFAULT_TEAM;
	try {
		const raw = readFileSync(file, "utf8").trim();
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
 * 2. otherwise read the env var `PI_STEWARD_TEAM` (used if legal, ignored if illegal);
 * 3. finally read the project pointer `.pi/steward/active-team`, falling back to `"default"` when missing or invalid.
 */
export function resolveTeamName(root: string, explicitTeam?: string): string {
	if (explicitTeam !== undefined) return normalizeTeamName(explicitTeam);
	const envTeam = process.env.PI_STEWARD_TEAM?.trim();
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
	for (const base of [join(root, STEWARD_DIR), join(root, LEGACY_STEWARD_DIR)]) {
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
export function createTeamDir(root: string, teamName: string): StewardPaths {
	const normalized = assertNamedTeam(teamName);
	const paths = stewardPaths(root, normalized);
	if (existsSync(paths.root)) {
		throw new Error(`Team "${normalized}" already exists`);
	}
	mkdirSync(paths.root, { recursive: true });
	return paths;
}

/**
 * State directory root of the current team (all teams under `.pi/steward/teams/<name>`, the default team under `.pi/steward/teams/default`).
 */
export function stewardRoot(root: string, teamName?: string): string {
	const resolved = resolveTeamName(root, teamName);
	return existingTeamDir(root, resolved) ?? join(projectStewardRoot(root), TEAMS_DIR, resolved);
}

/** Derive the full state directory layout from the project root (and an optional team name). */
export function stewardPaths(root: string, teamName?: string): StewardPaths {
	const resolved = resolveTeamName(root, teamName);
	const projectBase = projectStewardRoot(root);
	const base = existingTeamDir(root, resolved) ?? join(projectBase, TEAMS_DIR, resolved);
	const locks = join(root, STEWARD_LOCK_DIR, TEAMS_DIR, resolved);
	return {
		projectRoot: root,
		teamName: resolved,
		root: base,
		locks,
		projectConfig: join(projectBase, "config.json"),
		tmp: join(projectBase, "tmp"),
		agents: join(base, "agents"),
		team: join(base, "team.json"),
		status: join(base, "status"),
		reports: join(base, "reports"),
		tasks: join(base, "tasks.json"),
		assignedTasks: join(base, "assigned-tasks.json"),
		notes: join(base, "notes"),
		sessions: join(base, "sessions"),
		config: join(base, "config.json"),
		plan: join(base, "plan.md"),
		planDraft: join(base, "plan.draft.md"),
		board: join(base, "board.md"),
		boards: join(base, "boards"),
		facts: join(base, "facts.json"),
		logs: join(base, "logs"),
		metrics: join(base, "logs", "metrics.jsonl"),
		taskHistory: join(base, "logs", "task-history.jsonl"),
		timeline: join(base, "logs", "timeline.jsonl"),
		tokenTrace: join(base, "logs", "token-trace.jsonl"),
		approval: join(base, "approval.json"),
		archive: join(base, "archive"),
	};
}

/** Return the new and legacy state roots for the given team (reused by worktree scanning and cleanup). */
export function teamStateDirs(root: string, teamName?: string): string[] {
	const resolved = resolveTeamName(root, teamName);
	return [join(root, STEWARD_DIR, TEAMS_DIR, resolved), join(root, LEGACY_STEWARD_DIR, TEAMS_DIR, resolved)];
}

/** Legacy flat log file location (`.pi/steward/<filename>`), used for backward-compatible reads of historical records. */
export function legacyLogFile(paths: Pick<StewardPaths, "root">, filename: string): string {
	return join(paths.root, filename);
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
		}
	}
	return artifacts;
}

/**
 * Clear the steward state and logs of the given team (current team by default) without ever deleting project-level
 * config or other teams' data.
 *
 * - Default team `default`:
 *   - clears `.pi/steward/teams/default/` (and legacy `.steward/teams/default/`), keeping project-level `config.json`,
 *     `active-team` and other named teams;
 * - Named team `<name>`:
 *   - clears all files and logs inside `.pi/steward/teams/<name>/` (keeps the empty team directory usable).
 */
export function wipeStewardState(root: string, teamName?: string): { removed: string[] } {
	const resolved = resolveTeamName(root, teamName);
	const paths = stewardPaths(root, resolved);
	return withStateLock(paths, () => {
		// Capture the version watermark before the roster disappears: the stamp must dominate every revision any live
		// session may still be holding in memory, otherwise its `saveTeam()` would resurrect the wiped roster.
		const previousRevision = Math.max(rosterStampRevision(root, resolved), rosterRevisionOnDisk(root, resolved));
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Accept or drop the pending worktrees first:\n${worktrees.join("\n")}`);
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
		// The team directory and `team.json` stay gone (existing contracts); only this project-level stamp remains, so
		// `loadTeam()` continues the empty roster from a revision newer than anything a pre-wipe session holds.
		writeRosterStamp(root, resolved, previousRevision + 1);
		return { removed };
	});
}

/** Delete a named team directory entirely (refuses `default`; blocked while pending-acceptance worktrees exist). */
export function deleteTeamState(root: string, teamName: string): { removed: string[] } {
	const resolved = assertNamedTeam(teamName);
	const paths = stewardPaths(root, resolved);
	const removed = withStateLock(paths, () => {
		const previousRevision = Math.max(rosterStampRevision(root, resolved), rosterRevisionOnDisk(root, resolved));
		const worktrees = worktreeArtifacts(root, resolved);
		if (worktrees.length) throw new Error(`Team "${resolved}" has pending worktrees — accept or drop them first:\n${worktrees.join("\n")}`);
		const dirs: string[] = [];
		for (const dir of teamStateDirs(root, resolved)) {
			if (!existsSync(dir)) continue;
			rmSync(dir, { recursive: true, force: true });
			dirs.push(dir);
		}
		if (readActiveTeam(root) === resolved) {
			writeActiveTeam(root, DEFAULT_TEAM);
		}
		// Same version watermark as `wipeStewardState`: the deleted team's roster may only come back empty, never from
		// a session that still holds the pre-delete snapshot.
		writeRosterStamp(root, resolved, previousRevision + 1);
		return dirs;
	});
	// The lock directory (`paths.locks`) is kept as a whole and neither read nor deleted here: the lifecycle of the
	// residency registry and per-tree/bypass locks belongs to `withWorktreeLockRegistry` and the worktree cleanup
	// entry; touching the lock directory when deleting a team would delete in-use locks and swap inodes into double-holding.
	return { removed };
}

/** Shared board path (same value as `StewardPaths.board`, convenient to import on its own). */
export function boardFile(paths: StewardPaths): string {
	return paths.board;
}

/** Directories handed to git (sessions is not one of them). */
export function trackedDirs(paths: StewardPaths): string[] {
	return [paths.agents, paths.reports, paths.notes];
}

/** Member status file path. Names allow only `[A-Za-z0-9._-]`, validated by the caller. */
export function statusFile(paths: StewardPaths, name: string): string {
	return join(paths.status, `${name}.json`);
}

/**
 * Legacy flat-layout file name: generation 1 is `<name>.jsonl`, generation 2+ is `<name>.<generation>.jsonl`.
 *
 * That suffix has the same shape as the generation suffix (`<name>.<number>.jsonl`), so generation 2 of `a` and
 * generation 1 of member `a.2` land on the same string. Ownership must be checked via [`memberSessionFile`]
 * before using it.
 */
export function legacySessionStem(name: string, generation = 1): string {
	return generation > 1 ? `${name}.${generation}.jsonl` : `${name}.jsonl`;
}

/** Member session file path in the legacy flat layout (see [`legacySessionStem`]). */
export function legacySessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return join(paths.sessions, legacySessionStem(name, generation));
}

/**
 * Member session file path in the per-directory layout: `sessions/<name>/<generation>.jsonl`.
 *
 * The name sits in the directory level, so no flat `<name>.<number>.jsonl` can collide with it: conflicts are
 * eliminated by shape.
 */
export function canonicalSessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return join(paths.sessions, name, `${generation}.jsonl`);
}

/**
 * Member session file path (legacy flat shape).
 *
 * With generation (report H3): names can be re-hired, sessions cannot be inherited. Generation 1 keeps the legacy
 * path `sessions/<name>.jsonl` (so existing teams keep working), generation 2+ is `sessions/<name>.2.jsonl`.
 * This only computes the **shape**; whether that legacy path may be used is decided by [`memberSessionFile`].
 */
export function sessionFile(paths: StewardPaths, name: string, generation = 1): string {
	return legacySessionFile(paths, name, generation);
}

/** Minimal roster view needed to decide legacy-path ownership (structural type, avoiding a project ↔ team circular dependency). */
export interface SessionOwners {
	members: Record<string, { name: string; generation?: number; sessionFile?: string }>;
	retired?: Record<string, number>;
	recalls?: ReadonlyArray<{ name: string; member: { name: string; generation?: number; sessionFile?: string } }>;
}

/**
 * Whether the same-name identity `<name>.<generation>` exists (active / retired with a recorded generation / recalled).
 *
 * Only meaningful from generation 2: generation 1's legacy path is `<name>.jsonl`, and an extra name suffix can
 * never land on it.
 */
function shadowIdentity(owners: SessionOwners, name: string, generation: number): boolean {
	if (generation <= 1) return false;
	const shadow = `${name}.${generation}`;
	if (owners.members[shadow]) return true;
	if (owners.retired?.[shadow] !== undefined) return true;
	return (owners.recalls ?? []).some((entry) => entry.name === shadow);
}

/**
 * Whether the flat file name `stem` may belong to a **different** identity: a natural flat collision, or someone
 * else already bound to that path.
 *
 * With `strict`, generations that retired entries might use next also count: new hires use the strict rule (yield
 * when unsure), while old members with a recorded legacy path use the loose rule (do not move without hard proof,
 * to avoid losing history).
 */
function isFlatSessionStem(filePath: string | undefined, stem: string): boolean {
	if (!filePath || basename(filePath) !== stem) return false;
	const parent = dirname(filePath);
	return basename(parent) === "sessions" && basename(dirname(parent)) !== "sessions";
}

function stemTaken(owners: SessionOwners, ownName: string, stem: string, strict: boolean): boolean {
	const others: Array<{ who: string; member: { generation?: number; sessionFile?: string } }> = [];
	for (const [key, member] of Object.entries(owners.members)) {
		if (key !== ownName) others.push({ who: key, member });
	}
	for (const entry of owners.recalls ?? []) {
		if (entry.name !== ownName) others.push({ who: entry.name, member: entry.member });
	}
	for (const { who, member } of others) {
		if (isFlatSessionStem(member.sessionFile, stem)) return true;
		if (legacySessionStem(who, member.generation ?? 1) === stem) return true;
		// Another active identity still has a next generation: it will land in this namespace later, so claiming it
		// now plants a landmine.
		if (strict && legacySessionStem(who, (member.generation ?? 1) + 1) === stem) return true;
	}
	for (const [who, generation] of Object.entries(owners.retired ?? {})) {
		if (who === ownName) continue;
		if (legacySessionStem(who, generation) === stem) return true;
		if (strict && legacySessionStem(who, generation + 1) === stem) return true;
	}
	return false;
}

/**
 * Whether ownership of the legacy flat path is provable: no same-name identity `<name>.<generation>`, and no other
 * identity lands on this one either.
 */
export function legacySessionOwned(owners: SessionOwners, name: string, generation = 1, strict = false): boolean {
	if (shadowIdentity(owners, name, generation)) return false;
	return !stemTaken(owners, name, legacySessionStem(name, generation), strict);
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
			return realpathSync(probe);
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") return undefined;
			// An existing component whose target is missing is a dangling symlink: do not climb past it, because the
			// eventual target may appear outside the sessions root.
			try {
				lstatSync(probe);
				return undefined;
			} catch (lstatError) {
				if ((lstatError as { code?: string }).code !== "ENOENT") return undefined;
			}
			const parent = dirname(probe);
			if (parent === probe) return undefined;
			probe = parent;
		}
	}
}

/**
 * Whether a recorded session path resolves inside the team's `sessions` root (absolute or root-relative values are accepted).
 *
 * The check is lexical first: `resolve()` anchors a relative value at the team root but does not follow symlinks, so
 * `..` escapes are rejected even when the target does not exist. When the path exists, `realpath()` compares the
 * resolved target against the real sessions root, so a symlink (or a symlinked parent) cannot point outside the
 * sessions storage. A missing path is accepted only after the nearest existing ancestor passes the same realpath
 * check, and every existing component on the way is inspected: a dangling symlink (or any component that cannot be
 * resolved) rejects the path instead of climbing past it and accepting a target that may appear later. A missing
 * sessions root is accepted only when its own ancestor chain contains no dangling/unresolvable component.
 *
 * `memberSessionFile()` returns the normalized absolute spelling for relative input; the recorded relative string is
 * never passed through as-is (relative to the process cwd it would point at the wrong directory).
 */
function sessionFileWithinSessions(paths: StewardPaths, recorded: string): boolean {
	const sessionsRoot = resolve(paths.sessions);
	const candidate = resolve(paths.root, recorded);
	if (!strictlyWithin(sessionsRoot, candidate)) return false;
	let sessionsReal: string;
	try {
		sessionsReal = realpathSync(sessionsRoot);
	} catch (error) {
		// A missing sessions root cannot contain an existing file; accept it only when the root's own ancestor
		// chain contains no dangling symlink (the eventual target could otherwise appear outside the root).
		if ((error as { code?: string }).code !== "ENOENT") return false;
		return realPathOfExistingAncestor(sessionsRoot) !== undefined;
	}
	//  The sessions root itself must live inside the team's state directory: a `sessions` symlink pointing at another
	//  location would make every accepted path (legacy and canonical alike) resolve outside the team's storage.
	let teamReal: string;
	try {
		teamReal = realpathSync(resolve(paths.root));
	} catch {
		return false;
	}
	if (!strictlyWithin(teamReal, sessionsReal)) return false;
	let leafExists = false;
	try {
		lstatSync(candidate);
		leafExists = true;
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") return false;
	}
	if (!leafExists) {
		const ancestor = realPathOfExistingAncestor(candidate);
		return ancestor !== undefined && (ancestor === sessionsReal || strictlyWithin(sessionsReal, ancestor));
	}
	try {
		const candidateReal = realpathSync(candidate);
		return candidateReal !== sessionsReal && strictlyWithin(sessionsReal, candidateReal);
	} catch {
		return false;
	}
}

/** One recorded or default session path resolves outside the team's `sessions` root, so it must never be opened. */
export class SessionFileEscapeError extends Error {
	readonly member: string;
	readonly file: string;
	readonly sessionsRoot: string;
	constructor(member: string, file: string, sessionsRoot: string) {
		super(
			`session file ${JSON.stringify(file)} for member "${member}" resolves outside the team's sessions root ${JSON.stringify(sessionsRoot)}; refusing to read or write it (fix the roster record or the sessions directory)`,
		);
		this.name = "SessionFileEscapeError";
		this.member = member;
		this.file = file;
		this.sessionsRoot = sessionsRoot;
	}
}

/**
 * Member session file path (uniqueness first): the legacy flat path is read only when both "roster ownership is
 * provable" and "on-disk evidence" hold.
 *
 * Rules (corrected baseline from review task t-20261201120839-7f3c8c297501):
 * 1. Provable roster ownership = no same-name identity `<name>.<generation>` (active/retired/recalled) and no other
 *    identity's natural flat path or bound path lands on this one;
 * 2. ownership unprovable → never read the legacy file, use `sessions/<name>/<generation>.jsonl` instead;
 * 3. once ownership is provable, **on-disk evidence** (either one) is still required before keeping the legacy flat
 *    path:
 *    - this member itself registered this path in the roster (`recorded === legacy`, identity and generation recorded
 *      by that member), or
 *    - the legacy file does not exist at all (a fresh file may keep the legacy shape, consistent with existing docs
 *      and older versions);
 * 4. the legacy file exists but no member in the roster registered it (orphan legacy file) → use the per-directory
 *    layout and **do not read it**: we never guess on disk who a file belongs to.
 * 5. the legacy file always stays where it is: no migration, no rename, no deletion.
 * 6. the path that is actually returned (including the canonical fallback) must itself resolve inside `sessions/`; a
 *    fallback that also escapes (for example `sessions/<name>` being an outside symlink) raises `SessionFileEscapeError`
 *    instead of handing back an unsafe path nobody could open safely.
 *
 * `recorded` is the path already recorded in the roster:
 * - already in the per-directory layout → use it as-is, never recompute;
 * - still the legacy flat path → recorded by that member itself; after a loose-rule conflict re-check, use it as-is
 *   (existing teams must not lose session history);
 * - not passed (new hire) → strict rule, yield rather than claim a legacy file with no on-disk record.
 */
export function memberSessionFile(
	paths: StewardPaths,
	owners: SessionOwners,
	name: string,
	generation = 1,
	recorded?: string,
	warnings?: string[],
): string {
	const legacy = legacySessionFile(paths, name, generation);
	const canonical = canonicalSessionFile(paths, name, generation);
	let chosen = canonical;
	// A recorded path outside `sessions/` is not trusted: history may only point at this team's session storage, and an
	// escaped or absolute path would let a copied roster write somewhere else on this machine. Fall back to canonical.
	if (recorded && !sessionFileWithinSessions(paths, recorded)) {
		warnings?.push(
			`roster member "${name}": sessionFile ${JSON.stringify(recorded)} escapes the sessions root; using the canonical path ${canonical}`,
		);
	} else if (recorded && recorded !== legacy) {
		// Already in the per-directory layout: use it as-is, never roll back.
		chosen = resolve(paths.root, recorded);
	} else if (legacySessionOwned(owners, name, generation, recorded === undefined)) {
		// On-disk evidence 1: this member itself registered this legacy path in the roster.
		// On-disk evidence 2: the legacy file does not exist, so a fresh file keeps the legacy shape (existing teams keep
		// their path shape). Otherwise it is an orphan legacy file: do not read it, do not guess ownership.
		if (recorded === legacy || !existsSync(legacy)) chosen = legacy;
	}
	// The canonical fallback goes through the target, too: when `sessions/<name>` (or the whole sessions root) is itself a
	// symlink pointing outside, the fallback is exactly as unsafe as the recorded path. There is nothing safe to hand back
	// then, so fail loudly instead of opening a file outside the team's storage.
	if (!sessionFileWithinSessions(paths, chosen)) throw new SessionFileEscapeError(name, chosen, resolve(paths.sessions));
	return chosen;
}

/** Task report path. */
export function reportFile(paths: StewardPaths, taskId: string): string {
	return join(paths.reports, `${taskId}.md`);
}

/** Member handover note path. */
export function notesFile(paths: Pick<StewardPaths, "notes">, name: string): string {
	return join(paths.notes, `${name}.md`);
}

/** Fallback on-disk path for over-long task bodies (derived from the current team state directory; the default team and named teams are independent). */
export function taskBodyFile(paths: Pick<StewardPaths, "root">, taskId: string): string {
	return join(paths.root, "tasks", `${taskId}.md`);
}

/**
 * Task body path shown in the status block (only used for the "full text: read ..." pointer).
 *
 * Always derived from the current team state directory (the default team, named teams and the legacy `.steward/`
 * layout are independent), and **the pointer is returned only when the file really exists**: otherwise the caller
 * keeps only `get_task` and never falls back to the ledger's original `taskFile` value — a default-team relative
 * or absolute path recorded in an old ledger would point to a same-numbered body in another team, and a `read`
 * aimed at the wrong body is more dangerous than no pointer at all.
 * Legacy layouts need no rescue from ledger values: `stewardPaths` already derives them from `.steward`/`.pi/steward`
 * and the team name.
 */
export function taskBodyHint(
	paths: Pick<StewardPaths, "root">,
	taskId: string,
	expected?: string,
): string | undefined {
	const derived = taskBodyFile(paths, taskId);
	if (!existsSync(derived)) return undefined;
	if (expected === undefined) return derived;
	// The ledger is the contract authority: the body file must match the ledger byte for byte to be worth pointing at.
	// When crash/failure compensation leaves an older file in place, the read pointer must fall back to get_task rather
	// than let the member read the wrong contract.
	try {
		return readFileSync(derived, "utf8") === expected ? derived : undefined;
	} catch {
		return undefined;
	}
}

/** Role prompt path. */
export function agentFile(paths: StewardPaths, name: string): string {
	return join(paths.agents, `${name}.md`);
}

/**
 * Department-level board file path (`.pi/steward/boards/<dept>.md`).
 * Readable characters such as Chinese are kept; only `%` and cross-platform illegal path characters get reversible
 * percent-encoding, ruling out path traversal and collisions.
 */
export function departmentBoardFile(paths: Pick<StewardPaths, "boards">, department: string): string {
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

/** Team paused-state file path (`.pi/steward/.../pause-state.json`). */
export function pauseStateFile(paths: Pick<StewardPaths, "root">): string {
	return join(paths.root, "pause-state.json");
}

/** Boss pending-delivery buffer file path (`.pi/steward/.../boss-buffer.json`). */
export function bossBufferFile(paths: Pick<StewardPaths, "root">): string {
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
export function bossBufferOwnerFile(paths: Pick<StewardPaths, "root">, sessionId: string): string {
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
