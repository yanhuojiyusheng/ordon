import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	DEFAULT_TEAM,
	memberDir,
	memberPathInside,
	normalizeTeamName,
	ORDON_LOCK_DIR,
	ordonPaths,
	ordonRoot,
	teamStateDirs,
} from "../../project/paths.js";
import { readRegularFileSync } from "../safe-read-file.js";
import { ROOT_WORKTREE_GIT_LOCK_ID, WorktreeError, type WorktreeRecord } from "./types.js";

/**
 * Whether the path itself exists (without following symlinks).
 *
 * `existsSync` follows links: a broken link deliverable (`release-link -> missing`) is listed by git,
 * yet `existsSync` returns false, so "no deliverables" is concluded and the worktree is cleaned away.
 * `lstat` inspects the directory entry itself: a broken link still counts as existing and is left to the user.
 */
export function listedPathMayExist(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// Git listed this path; on permission or I/O errors its disappearance cannot be confirmed.
		return true;
	}
}

/** Task id in branch and directory names: keep only `[A-Za-z0-9._-]` to prevent path traversal. */
export function slug(taskId: string): string {
	const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, "-");
	return cleaned.replace(/^[-.]+/, "").slice(0, 64) || "task";
}

const BRANCH_COMPONENT_CHARS_RE = /^[A-Za-z0-9._-]+$/;

/** Whether a single path component is a legal Git branch component (`git check-ref-format` rules without `/`). */
function isSafeBranchComponent(component: string): boolean {
	return (
		BRANCH_COMPONENT_CHARS_RE.test(component) &&
		!component.startsWith(".") &&
		!component.includes("..") &&
		!component.endsWith(".") &&
		!component.endsWith(".lock")
	);
}

/**
 * Encode a branch component that is illegal for Git (`..`, trailing `.`, `.lock` suffix).
 * The `u+` marker keeps the namespace disjoint from every readable team/task component (which only allows
 * `[A-Za-z0-9._-]`), so encoded names can never collide with an existing team's branch prefix, while the
 * truncated SHA-256 suffix keeps distinct illegal components collision-free instead of folding characters to `-`.
 */
function encodeBranchComponent(component: string): string {
	const hash = createHash("sha256").update(component, "utf8").digest("hex").slice(0, 12);
	return `u+${hash}`;
}

/** Keep legal branch components readable (preserving existing team/task branches); encode only Git-illegal ones. */
function branchComponent(component: string): string {
	return isSafeBranchComponent(component) ? component : encodeBranchComponent(component);
}

/** Branch path component of a named team (`ordon-team/<segment>/`); legal names stay unchanged, illegal branch forms are hashed. */
export function teamBranchSegment(teamName: string): string {
	return branchComponent(normalizeTeamName(teamName));
}

const ASCII_DEPT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CLAIM_ARTIFACT_RE = /\.claim(?:\.(?:stale|pruned)\.[^/\\]+)?$/;

/** Strictly match the `.claim` / `.claim.stale.*` / `.claim.pruned.*` placeholder files created by `createWorktree`, so real worktree directories containing `.claim` are never touched. */
export function isClaimArtifactName(entry: string): boolean {
	return CLAIM_ARTIFACT_RE.test(entry);
}

/**
 * Generate a stable, collision-free, pure-ASCII and valid git branch taskId for a department main-branch worktree (also used as directory name, branch suffix and lock name).
 * Pure lowercase ASCII short department names stay readable (e.g. `dept-eng`); names with uppercase letters (to avoid collisions on case-insensitive macOS/Windows filesystems),
 * non-ASCII, special characters, the `.claim` placeholder substring or git-invalid branch forms (`..`, trailing `.`, `.lock` suffix) all go through a truncated SHA-256 hash (`dept-u-<12hex>`),
 * ruling out `slug()` folding collisions, `pruneStaleWorktreeArtifacts` mishits or `git worktree add -b` failing on an invalid branch name.
 */
export function departmentWorktreeId(department: string): string {
	const name = department.trim();
	if (!name) {
		throw new WorktreeError(
			"department name is empty; cannot build a stable id for the department main branch",
			"部门名不能为空，无法生成部门主分支标识",
		);
	}
	if (
		ASCII_DEPT_ID_RE.test(name) &&
		!name.startsWith("u-") &&
		!name.includes("..") &&
		!name.includes(".claim") &&
		!name.endsWith(".") &&
		!name.endsWith(".lock")
	) {
		return `dept-${name}`;
	}
	const hash = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 12);
	return `dept-u-${hash}`;
}

/** Whether a worktree record is a department main-branch worktree. */
export function isDepartmentWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "department";
}

/** Whether a worktree record is a member's disposable experimental scratch worktree. */
export function isScratchWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "scratch";
}

/** Whether a worktree record is a disposable combined integration verification snapshot (`snap-*`). */
export function isSnapshotWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "snapshot";
}

/** Generate a short unique snapshot worktree id (`snap-<8hex>`). */
export function makeSnapshotWorktreeId(): string {
	return `snap-${randomBytes(4).toString("hex")}`;
}

/** Whether a worktree identifier uses the experimental scratch prefix (`scratch-*`). */
export function looksLikeScratchId(taskId: string): boolean {
	return /^scratch-/i.test(taskId.trim());
}

/** Sanitize an experimental scratch tag into a short lowercase git-safe label (`[a-z0-9._-]`, max 24 chars). */
export function sanitizeScratchTag(tag: string | undefined): string {
	if (typeof tag !== "string") return "";
	const cleaned = tag
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "";
	return cleaned.length > 24 ? cleaned.slice(0, 24).replace(/[.-]+$/g, "") : cleaned;
}

/** Deterministic experimental scratch worktree identifier under a member's own `worktrees/` folder (`scratch-<taskId>-<tag>`). */
export function scratchWorktreeId(ownerTaskId: string, tag: string): string {
	const safeTag = sanitizeScratchTag(tag);
	if (!safeTag) {
		throw new WorktreeError(
			`invalid experimental worktree tag ${JSON.stringify(tag)} (use letters, digits, ".", "_" or "-")`,
			`无效的实验工作树标签 ${JSON.stringify(tag)}（仅支持字母、数字、.、_、-）`,
		);
	}
	const taskPart = slug(ownerTaskId).slice(0, 48).replace(/[.-]+$/g, "") || "task";
	return `scratch-${taskPart}-${safeTag}`;
}

/**
 * The taskId of a department main branch is always generated by `departmentWorktreeId` and starts with `dept-` (ordinary tasks always use `t-<timestamp>-<hash>`).
 * After an index loss this is the only remaining identity clue: without it the department tree is treated as an ordinary task tree, and residency, nested target and child protection all fail.
 */
export function looksLikeDepartmentId(taskId: string): boolean {
	return taskId.startsWith("dept-");
}

/**
 * Isolated worktree directory path:
 * - Department main branch (`kind: "department"` or `dept-*` id): `<state>/departments/<deptId>/worktree`
 * - Member task or experimental scratch (`owner` specified): `<state>/members/<memberDir>/worktrees/<taskId>`
 * - Unassigned fallback (standalone/low-level callers, never allowed for `scratch`): `<state>/worktrees/<taskId>`
 */
export function worktreePath(
	root: string,
	taskId: string,
	teamName: string = DEFAULT_TEAM,
	options: { kind?: "task" | "department" | "scratch"; owner?: string; ownerGeneration?: number; ownerSessionFile?: string } = {},
): string {
	const state = ordonRoot(root, teamName);
	const taskSlug = slug(taskId);
	if (options.kind === "department" || looksLikeDepartmentId(taskId)) {
		return join(state, "departments", taskSlug, "worktree");
	}
	if (options.kind === "scratch" && !options.owner) {
		throw new WorktreeError(
			"experimental scratch worktrees require an owning member so they stay inside that member's folder",
			"实验性 scratch 工作树必须指定所属成员，以确保建在成员自己的目录下",
		);
	}
	if (options.owner) {
		const dir = memberDir(
			{ root: state, members: join(state, "members") },
			options.owner,
			options.ownerGeneration ?? 1,
			options.ownerSessionFile,
		);
		return join(dir, "worktrees", taskSlug);
	}
	return join(state, "worktrees", taskSlug);
}

/** Team prefix of isolated temporary branches (default team `ordon/`, named teams `ordon-team/<team>/`, Git-illegal team components encoded without collisions). */
export function worktreeBranchPrefix(teamName: string = DEFAULT_TEAM): string {
	const resolved = normalizeTeamName(teamName);
	return resolved === DEFAULT_TEAM ? "ordon/" : `ordon-team/${teamBranchSegment(resolved)}/`;
}

/**
 * Whether a branch belongs to this team's isolated temporary branches. The fallback scan, cleanup and orphan-branch reclaim share this single judgement so the rule cannot drift:
 * the old implementation recognized only `ordon/`, so named teams' branches were recorded as empty strings and could not be deleted during cleanup, and a rebuild of the same taskId hit
 * `branch already exists`.
 *
 * Without a teamName it judges by the default team (`ordon/`) and never guesses "any team": callers without team context
 * being unable to delete another team's branches is acceptable (the scene is kept); the reverse, treating every `ordon-team/<any-team>/` as
 * its own temporary branch, would delete other teams' pending merges without ownership evidence.
 */
export function isWorktreeBranch(branch: string, teamName: string = DEFAULT_TEAM): boolean {
	return branch.startsWith(worktreeBranchPrefix(teamName));
}

/** Temporary branch name during isolation (the default team keeps `ordon/<taskId>`, named teams use `ordon-team/<team>/<taskId>` to avoid collisions; Git-illegal components are encoded). */
export function worktreeBranch(taskId: string, teamName: string = DEFAULT_TEAM): string {
	return `${worktreeBranchPrefix(teamName)}${branchComponent(slug(taskId))}`;
}

/** The corresponding team's worktree lock file; reclaimable by the caller once checkout and index are cleaned. */
export function worktreeLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(ordonPaths(root, teamName).locks, `worktree-${slug(taskId)}.sqlite`);
}

/** Short-lived git write mutex for the corresponding worktree (serializes cross-process concurrent merge / sync, without conflicting with long-lived members' shared lock); the root main directory uses `ROOT_WORKTREE_GIT_LOCK_ID`. */
export function worktreeGitLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(ordonPaths(root, teamName).locks, `worktree-git-${slug(taskId)}.sqlite`);
}

/**
 * The repository-level git write mutex for merges into the root main directory.
 *
 * It must live in the project lock directory, not a team-private one: the root main directory is shared by every team,
 * so a team-scoped path would let two teams merge the same repository at once (index.lock collisions, staging from the wrong scene).
 */
export function rootWorktreeGitLockFile(root: string): string {
	return join(root, ORDON_LOCK_DIR, `worktree-git-${ROOT_WORKTREE_GIT_LOCK_ID}.sqlite`);
}

export function hasCheckoutInState(state: string, slugName: string): boolean {
	if (existsSync(join(state, "worktrees", slugName))) return true;
	if (existsSync(join(state, "departments", slugName, "worktree"))) return true;
	const membersDir = join(state, "members");
	if (existsSync(membersDir)) {
		try {
			for (const entry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				if (existsSync(join(membersDir, entry.name, "worktrees", slugName))) return true;
			}
		} catch {
			// Ignore unreadable member container; conservative checks fall back to index/git probes.
		}
	}
	return false;
}

export function hasCheckoutOrIndexForSlug(root: string, slugName: string, teamName: string = DEFAULT_TEAM): boolean {
	for (const state of teamStateDirs(root, teamName)) {
		if (hasCheckoutInState(state, slugName)) return true;
		if (existsSync(join(state, "worktree-index", `${slugName}.json`))) return true;
	}
	return false;
}

export function canonicalDir(dir: string): string {
	const abs = resolve(dir);
	try {
		return realpathSync.native(abs);
	} catch {
		return abs;
	}
}

/**
 * Whether a member-owned worktree path is only *lexically* inside `members/` (department and unassigned scenes live under `<state>/worktrees` and are exempt).
 *
 * The lexical check must come first: a `members/<dir>` symlink still spells `members/...`, so only the realpath decides whether the write lands outside.
 */
function memberOwnedWorktreePath(state: string, path: string): boolean {
	const members = resolve(state, "members");
	const candidate = resolve(path);
	const rel = relative(members, candidate);
	if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
	// Match across ancestor symlinks (e.g. macOS `/var` vs `/private/var`) without following any symlink inside `members/`.
	const realState = canonicalDir(state);
	let cur = dirname(candidate);
	for (;;) {
		if (basename(cur) === "members" && canonicalDir(dirname(cur)) === realState) {
			return true;
		}
		const parent = dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
}

/**
 * Refuse a member-owned isolated path that escapes `members/` through an outside (or dangling) symlink.
 *
 * `git worktree add`, the directory `mkdir` and the removal fallback `rmSync(record.path, …)` all follow symlinks, so a
 * tampered `members/<dir>` or `members/<dir>/worktrees` would create or delete scenes outside the team's storage.
 */
export function assertMemberWorktreeInside(state: string, path: string, what: "create" | "remove"): void {
	if (!memberOwnedWorktreePath(state, path)) return;
	if (memberPathInside({ root: state, members: join(state, "members") }, resolve(path))) return;
	throw new WorktreeError(
		`refusing to ${what} ${path}: its member directory resolves outside ${join(state, "members")} (fix the members directory or the recorded session path)`,
		`拒绝${what === "create" ? "创建" : "删除"} ${path}：其成员目录解析到 ${join(state, "members")} 之外（请修复成员目录或记录的会话路径）`,
	);
}

export function isAnyOrdonManagedBranch(branch: string): boolean {
	return branch.startsWith("ordon/") || branch.startsWith("ordon-team/");
}

export function isProtectedTrunkBranch(branch: string): boolean {
	return branch === "main" || branch === "master";
}

export function parseWorktreePathShape(path: string): { stateDir: string; stem: string; kind?: "department" | "task" } {
	const base = basename(path);
	const parent = dirname(path);
	const grandParent = dirname(parent);
	if (base === "worktree" && basename(grandParent) === "departments") {
		return { stateDir: dirname(grandParent), stem: basename(parent), kind: "department" };
	}
	if (basename(parent) === "worktrees" && basename(dirname(grandParent)) === "members") {
		return { stateDir: dirname(dirname(grandParent)), stem: base, kind: "task" };
	}
	return { stateDir: grandParent, stem: base };
}

export function matchOwnedWorktreePath(
	states: readonly string[],
	checkoutPath: string,
): { state: string; taskId: string; isDepartment: boolean } | undefined {
	const parsed = parseWorktreePathShape(checkoutPath);
	const matchedState = states.find((state) => {
		if (parsed.kind === "department") {
			return (
				dirname(dirname(dirname(checkoutPath))) === state &&
				basename(dirname(dirname(checkoutPath))) === "departments" &&
				basename(checkoutPath) === "worktree"
			);
		}
		if (parsed.kind === "task") {
			return (
				dirname(dirname(dirname(dirname(checkoutPath)))) === state &&
				basename(dirname(dirname(dirname(checkoutPath)))) === "members" &&
				basename(dirname(checkoutPath)) === "worktrees"
			);
		}
		return dirname(checkoutPath) === join(state, "worktrees");
	});
	if (!matchedState) return undefined;
	return {
		state: matchedState,
		taskId: parsed.stem,
		isDepartment: parsed.kind === "department" || looksLikeDepartmentId(parsed.stem),
	};
}

export function recordFile(path: string, taskId?: string): string {
	const parsed = parseWorktreePathShape(path);
	return join(parsed.stateDir, "worktree-index", `${taskId ? slug(taskId) : parsed.stem}.json`);
}

export function pathWithinState(stateDir: string, candidate: string): boolean {
	const rel = relative(canonicalDir(stateDir), canonicalDir(candidate));
	return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

export function hasGitMetadata(repoDir: string): boolean {
	const st = lstatSync(join(repoDir, ".git"), { throwIfNoEntry: false });
	if (!st) return false;
	if (st.isDirectory()) return existsSync(join(repoDir, ".git", "HEAD"));
	return st.isFile();
}

export function hasAnyAncestorGit(startDir: string): boolean {
	let cur = startDir;
	for (;;) {
		if (existsSync(join(cur, ".git"))) return true;
		const parent = dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
}

export function hasCandidateWorktreeDirForSlug(states: readonly string[], idSlug: string): boolean {
	for (const state of states) {
		if (existsSync(join(state, "worktrees", idSlug))) return true;
		if (existsSync(join(state, "departments", idSlug, "worktree"))) return true;
		const membersDir = join(state, "members");
		if (!existsSync(membersDir)) continue;
		try {
			for (const entry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				if (existsSync(join(membersDir, entry.name, "worktrees", idSlug))) return true;
			}
		} catch {
			return true;
		}
	}
	return false;
}

export function hasRegisteredGitWorktreeForSlug(repoRootDir: string, idSlug: string): boolean {
	const wtAdminDir = join(repoRootDir, ".git", "worktrees");
	if (!existsSync(wtAdminDir)) return false;
	const needle1 = `/${idSlug}/.git`;
	const needle2 = `/${idSlug}/worktree/.git`;
	try {
		for (const entry of readdirSync(wtAdminDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const gitdirRaw = readRegularFileSync(join(wtAdminDir, entry.name, "gitdir"));
			if (gitdirRaw === undefined) return true;
			const normalized = gitdirRaw.replace(/\\/g, "/").trim();
			if (normalized.endsWith(needle1) || normalized.endsWith(needle2)) return true;
		}
		return false;
	} catch {
		return true;
	}
}
