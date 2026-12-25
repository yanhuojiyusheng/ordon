import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
	dirname,
	isAbsolute,
	join,
	resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { matchesScopePattern, type WriteScopeEntry } from "../../workflow/brief.ts";
import {
	BASH_PNPM_ENV_PREFIX,
	GIT_WORKTREE_GITDIR_RE,
	OWN_MEMBER_WORKTREE_RE,
	PWSH_PNPM_ENV_PREFIX,
	STEWARD_ROOT_ARTIFACT_RE,
	STEWARD_ROOT_TMP_RE,
	STEWARD_TASK_WORKTREE_ID_RE,
	STEWARD_WORKTREE_MAIN_ROOT_RE,
	STEWARD_WORKTREE_PATH,
	TOUCHES_SCRATCH_DIR,
} from "./reasons.ts";

/**
 * Whether `abs` (canonicalized) falls inside a personal experimental scratch worktree (`members/<ownDir>/worktrees/scratch-*`)
 * belonging to the same member whose active isolated worktree is `normCwd` (or whose own `members/<ownDir>/worktrees` directory
 * was supplied explicitly when working inside a shared team-level workflow worktree `<state>/worktrees/<wfId>`).
 */
function isOwnScratchWorktreePath(abs: string, normCwd: string, explicitOwnWorktreesDir?: string): boolean {
	const match = OWN_MEMBER_WORKTREE_RE.exec(normCwd);
	const ownWorktreesDir = match
		? match[1]!
		: explicitOwnWorktreesDir?.trim()
			? canonicalExistingPath(explicitOwnWorktreesDir.trim()).replace(/\\/g, "/").replace(/\/+$/, "")
			: undefined;
	if (!ownWorktreesDir) return false;
	if (!abs.startsWith(`${ownWorktreesDir}/`)) return false;
	const rel = abs.slice(ownWorktreesDir.length + 1);
	const firstSeg = rel.split("/")[0] ?? "";
	if (!/^scratch-[^/]+$/i.test(firstSeg)) return false;
	try {
		// Only permit writes into a real tool-created linked git worktree (`scratch-*/.git` file), never an arbitrary directory.
		return statSync(join(ownWorktreesDir, firstSeg, ".git")).isFile();
	} catch {
		return false;
	}
}

const TOOL_PATH_UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Reproduce Pi's `resolveToCwd` input normalization for `write`/`edit` paths: unicode-space folding, `@` prefix stripping,
 * `~` home expansion and `file://` URL decoding, in Pi's own order. The guards must judge the path the tool will actually
 * write, not the raw spelling (otherwise `@/abs/path` or `~/x` reads as a harmless worktree-relative name while Pi writes outside).
 */
export function normalizeToolInputPath(rawPath: string): string {
	let normalized = rawPath.replace(TOOL_PATH_UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized === "~") return homedir();
	if (normalized.startsWith("~/") || normalized.startsWith("~\\")) return join(homedir(), normalized.slice(2));
	if (/^file:\/\//i.test(normalized)) {
		try {
			return fileURLToPath(normalized);
		} catch {
			return normalized;
		}
	}
	return normalized;
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Symlink-aware canonicalization of an absolute path that also resolves *dangling* symlinks.
 *
 * `realpathSync` throws ENOENT as soon as one component is a symlink whose target does not exist yet, and the old
 * nearest-existing-ancestor fallback then kept the literal spelling — so a dangling link inside a worktree pointing at
 * `../../../../src/newfile.ts` looked like a harmless in-worktree path while a later `write` through it creates the file
 * at the link target in the main repo. Walking the components one by one resolves every link (existing or dangling)
 * relative to its own parent directory, which is exactly where the kernel places the file.
 */
/** Concatenate a base directory and relative path without lexically collapsing `symlink/..` segments. */
function joinRawPath(base: string, rel: string): string {
	const cleanBase = base.replace(/\\/g, "/").replace(/\/+$/, "");
	const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
	return cleanRel ? `${cleanBase || "/"}/${cleanRel}` : cleanBase || "/";
}

function resolveSymlinkAwarePath(abs: string): string {
	const normalized = abs.replace(/\\/g, "/");
	const drive = /^([A-Za-z]:)(\/|$)/.exec(normalized);
	const root = drive ? `${drive[1]}/` : "/";
	const queue = (drive ? normalized.slice(root.length) : normalized.replace(/^\/+/, "")).split("/").filter(Boolean);
	let current = root;
	let hops = 0;
	while (queue.length > 0) {
		const segment = queue.shift();
		if (segment === undefined) break;
		if (segment === ".") continue;
		if (segment === "..") {
			const parent = dirname(current);
			current = parent === current ? current : parent;
			continue;
		}
		const next = current.endsWith("/") ? `${current}${segment}` : `${current}/${segment}`;
		let linkTarget: string | undefined;
		try {
			if (lstatSync(next).isSymbolicLink()) linkTarget = readlinkSync(next);
		} catch {
			// Nonexistent or unreadable component: keep it literally (nothing below it can exist yet).
		}
		if (linkTarget === undefined) {
			current = next;
			continue;
		}
		hops += 1;
		if (hops > MAX_SYMLINK_HOPS) return current === "/" ? "/" : next;
		const targetNormalized = linkTarget.replace(/\\/g, "/");
		if (isAbsolute(linkTarget)) {
			const targetDrive = /^([A-Za-z]:)(\/|$)/.exec(targetNormalized);
			const targetRoot = targetDrive ? `${targetDrive[1]}/` : "/";
			const targetQueue = (targetDrive ? targetNormalized.slice(targetRoot.length) : targetNormalized.replace(/^\/+/, ""))
				.split("/")
				.filter(Boolean);
			queue.unshift(...targetQueue);
			current = targetRoot;
		} else {
			// Relative symlink targets expand from `current` (the link's already-resolved parent) without
			// lexically collapsing `symlink/..` ahead of symlink traversal.
			const targetQueue = targetNormalized.split("/").filter(Boolean);
			queue.unshift(...targetQueue);
		}
	}
	return current;
}

export function canonicalExistingPath(target: string): string {
	return resolveSymlinkAwarePath(isAbsolute(target) ? target : joinRawPath(process.cwd(), target));
}

/** Prefer deriving the real main repository root from the `.git` file pointer (tolerating a start from a subdirectory), falling back to the path regex when unreadable. */
export function resolveWorktreeMainRoot(cwd: string): string | undefined {
	const trimmed = cwd.trim();
	if (!trimmed) return undefined;
	try {
		const gitPointer = join(trimmed, ".git");
		if (statSync(gitPointer).isFile()) {
			const content = readFileSync(gitPointer, "utf8");
			const line = content.split(/\r?\n/).find((item) => item.trim().toLowerCase().startsWith("gitdir:"));
			if (line) {
				const rawGitDir = line.slice(line.indexOf(":") + 1).trim();
				if (rawGitDir) {
					const absGitDir = canonicalExistingPath(isAbsolute(rawGitDir) ? rawGitDir : resolve(trimmed, rawGitDir))
						.replace(/\\/g, "/")
						.replace(/\/+$/, "");
					const byGitDir = GIT_WORKTREE_GITDIR_RE.exec(absGitDir);
					if (byGitDir?.[1]) return byGitDir[1];
				}
			}
		}
	} catch {
		// Ignore a failed `.git` read and fall back to the path regex.
	}
	const normCwd = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
	const byPath = STEWARD_WORKTREE_MAIN_ROOT_RE.exec(normCwd);
	if (byPath?.[1]) return byPath[1];
	return undefined;
}

/** Extract the owning taskId when `cwd` is an isolated task worktree (`members/<dir>/worktrees/<taskId>` or legacy `worktrees/<taskId>`); returns `undefined` for department worktrees and the main repo. */
export function worktreeTaskIdFromCwd(cwd: string): string | undefined {
	const trimmed = cwd.trim();
	if (!trimmed) return undefined;
	const norm = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
	const match = STEWARD_TASK_WORKTREE_ID_RE.exec(norm);
	return match?.[1]?.trim() || undefined;
}

/** Whether a directory is an isolated git worktree (holding the worktree lock, sitting under the steward worktrees directory, or a `.git` file pointer that is not the project root's). */
export function isIsolatedWorktreeDir(cwd: string, hasWorktreeLock = false, projectRoot?: string): boolean {
	if (hasWorktreeLock) return true;
	const trimmed = cwd.trim();
	if (!trimmed) return false;
	if (STEWARD_WORKTREE_PATH.test(trimmed)) return true;
	if (projectRoot && projectRoot.trim()) {
		const normCwd = canonicalExistingPath(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
		const normProj = canonicalExistingPath(projectRoot.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
		if (normCwd === normProj) return false;
	}
	try {
		return statSync(join(trimmed, ".git")).isFile();
	} catch {
		return false;
	}
}

export function isNodeModulesPath(rawPath: string): boolean {
	const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
	return (
		cleaned === "node_modules" ||
		cleaned.endsWith("/node_modules") ||
		cleaned === "node_modules/.pnpm" ||
		cleaned.endsWith("/node_modules/.pnpm")
	);
}

export function isSafeScratchDest(rawPath: string): boolean {
	const cleaned = normalizeToolInputPath(rawPath).trim().replace(/\\/g, "/").replace(/\/+$/, "");
	if (!cleaned) return false;
	if (cleaned.split("/").includes("..")) return false;
	// Only real temporary directories are external scratch. `$TMPDIR/...` / `${TMPDIR}/...` are NOT expanded by Pi's
	// `write`/`edit` (they resolve as literal worktree-relative directories), so treating them as safelisted scratch
	// let a member write anywhere through a planted `$TMPDIR` symlink.
	return (
		cleaned === "/tmp" ||
		cleaned.startsWith("/tmp/") ||
		cleaned === "/var/tmp" ||
		cleaned.startsWith("/var/tmp/")
	);
}

/** Whether the target path of `write`/`edit` falls inside the isolated worktree's `node_modules` tree (temporary `/tmp` directories are allowed). */
export function isWorktreeNodeModulesWritePath(rawPath: string, cwd: string, isolated = false): boolean {
	const trimmed = normalizeToolInputPath(rawPath).trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	const resolvedTarget = isAbsolute(normalizedRaw) ? resolve(normalizedRaw) : resolve(cwd, normalizedRaw);
	const abs = resolvedTarget.replace(/\\/g, "/");
	const normCwd = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	const canonicalAbs = canonicalExistingPath(resolvedTarget).replace(/\\/g, "/");
	const canonicalCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	const canonicalModules = canonicalExistingPath(join(canonicalCwd, "node_modules")).replace(/\\/g, "/").replace(/\/+$/, "");
	const isInside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);
	if (isolated) {
		const cwdModules = `${normCwd}/node_modules`;
		if (isInside(abs, cwdModules) || isInside(canonicalAbs, canonicalModules)) return true;
		// A symlinked package inside node_modules can resolve past node_modules; inspect existing ancestors so the lexical alias
		// (alias -> node_modules) is still recognized even when a deeper package symlink points into the main repo.
		let probe = dirname(resolvedTarget);
		while (probe !== dirname(probe)) {
			if (isInside(canonicalExistingPath(probe).replace(/\\/g, "/").replace(/\/+$/, ""), canonicalModules)) return true;
			if (probe === normCwd) break;
			probe = dirname(probe);
		}
	}
	const worktreeNodeModules = /(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:worktrees\/[^/]+|members\/[^/]+\/worktrees\/[^/]+|departments\/[^/]+\/worktree)\/node_modules(?:\/|$)/;
	return worktreeNodeModules.test(abs) || worktreeNodeModules.test(canonicalAbs);
}

/**
 * Decide whether a `write`/`edit` target path inside an isolation worktree escapes to the main repo root or another task's worktree.
 *
 * Allowed:
 * - inside the current isolation worktree directory (`node_modules/**` is separately blocked by `isWorktreeNodeModulesWritePath`);
 * - team state directories under the main repo's `.pi/steward/**` (or `.steward/**`) that are not `worktrees/` (e.g. the shared `patches/` archive).
 */
export function isWorktreeOutOfBoundsWritePath(
	rawPath: string,
	cwd: string,
	isolated = false,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	if (!isolated && !isIsolatedWorktreeDir(cwd)) return false;
	const trimmed = normalizeToolInputPath(rawPath).trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	// `$TMPDIR/...` is a literal worktree-relative path for Pi's `write`/`edit` (no env expansion), so it gets the same
	// canonical containment check as any other relative path (a "."-pointing `$TMPDIR` symlink would otherwise be a bypass).
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : joinRawPath(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (abs === normCwd || abs.startsWith(`${normCwd}/`)) return false;
	if (isOwnScratchWorktreePath(abs, normCwd, ownWorktreesDir)) return false;
	// `repoRoot` can be narrower than the git repository (a monorepo sub-package root), so the containment root is the union of
	// the root inferred from the `.git` pointer and the project root: a path inside either of them leaves the worktree.
	const rawRoots = [resolveWorktreeMainRoot(cwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined];
	const roots = rawRoots
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter((root, index, all) => all.indexOf(root) === index);
	const mainRoot = roots.find((root) => abs === root || abs.startsWith(`${root}/`));
	if (!mainRoot) return false;
	const rel = abs.slice(mainRoot.length + 1);
	// Allow only the team-shared frozen patch archive and project temp directory rooted at the repo root; main-repo sources,
	// nested look-alike paths, sibling packages, state ledgers and other worktrees are all hard-blocked.
	if (STEWARD_ROOT_ARTIFACT_RE.test(rel)) return false;
	return true;
}

export function findNearestGitRoot(cwd: string): string | undefined {
	let current = canonicalExistingPath(cwd);
	while (true) {
		try {
			statSync(join(current, ".git"));
			return current;
		} catch {
			// continue walking upward
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Whether a `manager` who does not yet reside in the department worktree (or another isolation worktree) needs a read-only `bash` sandbox:
 * only effective inside a git repo, aligned with the root-main-directory guard of `write`/`edit`, preventing bypasses through `bash` (`sed -i`, `git commit`,
 * `git merge` etc.) that rewrite the root main directory or merge into superior branches on their own; once resident in the department worktree the session is rebuilt on the new directory and the sandbox lifts automatically.
 * A non-git repo has no department main branch to switch to, so managers keep working in the main directory as usual.
 */
export function managerNeedsReadOnlyBash(cwd: string, hasWorktreeLock = false, projectRoot?: string): boolean {
	if (isIsolatedWorktreeDir(cwd, hasWorktreeLock, projectRoot)) return false;
	return findNearestGitRoot(cwd) !== undefined;
}

/** Whether a manager that has not entered its isolated worktree is trying to rewrite files in the git root repository directly. */
export function isManagerRootRepoWritePath(rawPath: string, cwd: string, repoRoot?: string): boolean {
	const normalizedRaw = normalizeToolInputPath(rawPath).trim();
	if (!normalizedRaw) return false;
	const gitRoot = repoRoot ? canonicalExistingPath(repoRoot) : findNearestGitRoot(cwd);
	if (!gitRoot) return false;
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : joinRawPath(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normRoot = gitRoot.replace(/\\/g, "/").replace(/\/+$/, "");
	if (abs !== normRoot && !abs.startsWith(`${normRoot}/`)) return false;
	const rel = abs.slice(normRoot.length + 1);
	// Preserve the existing monorepo sub-package contract here: a manager starting from a sub-package may still use
	// that sub-package's `.pi/steward/(tmp|patches)` state directory. Only out-of-bounds/read-only/writeScope guards
	// anchor their allowlists strictly to the repository root.
	if (/(?:^|\/)\.(?:pi\/)?steward(?:\/teams\/[^/]+)?\/(?:patches|tmp)(?:\/|$)/.test(rel)) return false;
	return true;
}

/** Whether the `write`/`edit` target path of a read-only analysis task (`readOnly: true`) falls inside the allowed `.pi/steward/tmp/**` temporary directory. */
export function isReadOnlyTaskAllowedWritePath(rawPath: string, cwd: string, repoRoot?: string): boolean {
	const trimmed = normalizeToolInputPath(rawPath).trim();
	if (!trimmed) return false;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : joinRawPath(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const baseRoot = (
		repoRoot
			? canonicalExistingPath(repoRoot)
			: resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? canonicalExistingPath(cwd)
	)
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	if (!abs.startsWith(`${baseRoot}/`)) return false;
	const rel = abs.slice(baseRoot.length + 1);
	return STEWARD_ROOT_TMP_RE.test(rel);
}

/**
 * When a member inside an isolated worktree (where `cwd !== projectRoot`) passes a relative `.pi/steward/tmp/...`
 * path to `write` / `edit`, transparently remap it to `<projectRoot>/.pi/steward/tmp/...` after verifying there
 * are no `..` traversals or symlink escapes. Returns `undefined` when no remap applies or the target fails validation.
 */
export function remapRelativeStewardTmpPath(rawPath: string, cwd: string, repoRoot?: string): string | undefined {
	const trimmed = normalizeToolInputPath(rawPath).trim();
	if (!trimmed) return undefined;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	if (isAbsolute(normalizedRaw)) return undefined;
	const stripped = normalizedRaw.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!stripped || stripped.split("/").includes("..")) return undefined;
	if (!STEWARD_ROOT_TMP_RE.test(stripped)) return undefined;
	const baseRoot = (
		repoRoot
			? canonicalExistingPath(repoRoot)
			: resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? canonicalExistingPath(cwd)
	)
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (!baseRoot || normCwd === baseRoot) return undefined;
	const mapped = join(baseRoot, stripped);
	return isReadOnlyTaskAllowedWritePath(mapped, cwd, repoRoot) ? mapped : undefined;
}

/**
 * Check whether a `write`/`edit` target violates an active task's `writeScope`.
 *
 * Returns the repository-relative path that was rejected, or `undefined` when the write is permitted
 * (matches `writeScope`, targets `.pi/steward/tmp/`, targets the member's own experimental `scratch-*` worktree,
 * or targets a path outside the repository/worktree).
 */
export function findWriteScopeViolationPath(
	rawPath: string,
	cwd: string,
	writeScope: readonly WriteScopeEntry[],
	repoRoot?: string,
	ownWorktreesDir?: string,
): string | undefined {
	if (writeScope.length === 0) return undefined;
	const trimmed = normalizeToolInputPath(rawPath).trim();
	if (!trimmed) return undefined;
	if (isReadOnlyTaskAllowedWritePath(trimmed, cwd, repoRoot)) return undefined;
	const normalizedRaw = trimmed.replace(/\\/g, "/");
	const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : joinRawPath(cwd, normalizedRaw))
		.replace(/\\/g, "/")
		.replace(/\/+$/, "");
	const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (isOwnScratchWorktreePath(abs, normCwd, ownWorktreesDir)) return undefined;
	if (abs === normCwd) return ".";
	if (abs.startsWith(`${normCwd}/`)) {
		const rel = abs.slice(normCwd.length + 1);
		if (STEWARD_ROOT_TMP_RE.test(rel)) return undefined;
		return writeScope.some((pattern) => matchesScopePattern(rel, pattern)) ? undefined : rel;
	}
	const roots = [resolveWorktreeMainRoot(cwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined]
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""));
	for (const root of roots) {
		if (abs === root) return ".";
		if (abs.startsWith(`${root}/`)) {
			const rel = abs.slice(root.length + 1);
			if (STEWARD_ROOT_TMP_RE.test(rel)) return undefined;
			return writeScope.some((pattern) => matchesScopePattern(rel, pattern)) ? undefined : rel;
		}
	}
	return undefined;
}

/**
 * Locate project-local toolchain binary directories (`node_modules/.bin` and `.venv/bin` / `.venv/Scripts`)
 * for a worktree shell command, preferring worktree-local directories and falling back to the main repository
 * so isolated worktrees inherit project JS and Python virtual-environment executables without symlinking `.venv`.
 */
export function resolveWorktreeBinDirs(cwd: string, repoRoot?: string): string[] {
	const trimmed = cwd.trim();
	const mainRoot = repoRoot?.trim() || (trimmed ? resolveWorktreeMainRoot(trimmed) : undefined);
	const roots: string[] = [];
	if (trimmed) roots.push(resolve(trimmed));
	if (mainRoot) {
		const absMain = resolve(mainRoot);
		if (!roots.includes(absMain)) roots.push(absMain);
	}
	const venvSub = process.platform === "win32" ? "Scripts" : "bin";
	const groups: Array<readonly string[]> = [
		roots.map((r) => join(r, "node_modules", ".bin")),
		roots.map((r) => join(r, ".venv", venvSub)),
	];
	const dirs: string[] = [];
	const seen = new Set<string>();
	for (const group of groups) {
		for (const candidate of group) {
			try {
				if (!statSync(candidate).isDirectory()) continue;
				const key = canonicalExistingPath(candidate);
				if (seen.has(key)) break;
				seen.add(key);
				dirs.push(candidate);
				break;
			} catch {
				// Skip nonexistent or inaccessible directories.
			}
		}
	}
	return dirs;
}

/**
 * Locate the primary project-local `node_modules/.bin` (or `.venv/bin`) directory for a worktree shell command.
 */
export function resolveWorktreeBinDir(cwd: string, repoRoot?: string): string | undefined {
	return resolveWorktreeBinDirs(cwd, repoRoot)[0];
}

function worktreePathEnvPrefix(toolName: "bash" | "powershell", binDirs: readonly string[]): string {
	if (binDirs.length === 0) return "";
	if (toolName === "powershell") {
		const joined = binDirs.map((d) => d.replace(/'/g, "''")).join(";");
		return `$env:PATH = '${joined};' + $env:PATH\n`;
	}
	const joined = binDirs.map((d) => `'${d.replace(/'/g, "'\\''")}'`).join(":");
	return `export PATH=${joined}:"$PATH"\n`;
}

/**
 * When commands run inside an isolation worktree, target a steward worktree path, or run `pnpm` in a `/tmp` temp directory:
 * 1. inject `pnpm_config_verify_deps_before_run=false` so pnpm 12+ does not auto-trigger an implicit `install` that rewrites main-repo `.pnpm` links;
 * 2. prepend `<worktree>/node_modules/.bin` and `<worktree>/.venv/bin` (each falling back to the main repository)
 *    to `PATH` when present so local project JS/Python executables always win over mismatched host/global shims.
 */
export function rewriteWorktreeBashEnv(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: { isolated?: boolean; repoRoot?: string } = {},
): boolean {
	if (record.toolName !== "bash" && record.toolName !== "powershell") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	const scratchPnpm = TOUCHES_SCRATCH_DIR.test(command) && /\b(?:pnpm|pn)(?:\.(?:exe|cmd))?\b/i.test(command);
	if (!isolated && !STEWARD_WORKTREE_PATH.test(command) && !scratchPnpm) return false;
	const pnpmPrefix = record.toolName === "powershell" ? PWSH_PNPM_ENV_PREFIX : BASH_PNPM_ENV_PREFIX;
	if (command.startsWith(pnpmPrefix)) return false;
	const binDirs = resolveWorktreeBinDirs(cwd, options.repoRoot);
	const pathPrefix = worktreePathEnvPrefix(record.toolName, binDirs);
	args.command = `${pnpmPrefix}${pathPrefix}${command}`;
	return true;
}
