/**
 * Pure, strip-types-safe Git working-tree state probes shared by `worktree.ts`,
 * `worktree-integration-preview.ts`, `dept-unit-inspect.ts`, and Rack disk queries.
 *
 * Strictly zero state mutations: only reads `.git` markers and runs read-only Git queries
 * with `sanitizedGitEnv`. Relative value imports keep the `.ts` suffix for Node
 * `--experimental-strip-types`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { safeHostGitEnv, sanitizedGitEnv } from "../project/git-env.ts";
import { STATE_PATHS } from "../project/state-paths.ts";
import { shellJoin } from "./readonly.ts";
import { readRegularFileSync } from "./report.ts";

/**
 * Project paths taking part in merge/diff/status: all paths minus Ordon state directories.
 * Uses file-level `:(top,exclude,glob)` patterns rather than `literal` so ignored top-level
 * `.pi/` directories never fail `git add -A` while nested state directories at any depth are also excluded.
 */
export const PROJECT_PATHS = [
	":(top)",
	...STATE_PATHS.flatMap((path) => [`:(top,exclude,glob)**/${path}`, `:(top,exclude,glob)**/${path}/**`]),
];

/** Result of one git command: a command that cannot run at all (git not installed) counts as failure, and never throws. */
export interface GitOutcome {
	ok: boolean;
	stdout: string;
	stderr: string;
	/** Exit status of the failed command; undefined means the command could not run at all (e.g. git is missing). */
	status?: number;
	/** System error code when the command could not run at all (`ENOENT`, `EACCES`, ...). */
	errorCode?: string;
}

/** An en/zh pair of the same receipt: `en` goes to the model, `zh` is the verbatim pre-migration Chinese original (command path only). */
export interface BilingualMessage {
	en: string;
	zh: string;
}

/**
 * Type of scene left by the previous unfinished operation in the directory.
 */
export type PendingState =
	| { kind: "merge"; conflicting: string[] }
	| { kind: "squash"; conflicting: string[] }
	| { kind: "rebase"; conflicting: string[] }
	| { kind: "am"; conflicting: string[] }
	| { kind: "cherry-pick"; conflicting: string[] }
	| { kind: "revert"; conflicting: string[] }
	| { kind: "unmerged"; conflicting: string[] };

/** Whether a failed merge actually left the isolated directory with an extra commit. */
export interface IsolationCommit {
	taskId: string;
	committed: boolean;
	message?: string;
}

/** Strip only the trailing newline of git output; never `trim()` (which corrupts leading spaces in `-z` paths). */
export function stripFinalNewline(text: string): string {
	return text.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

/** Parse `-z` output: split by NUL, preserving raw path bytes. */
export function splitNul(text: string): string[] {
	return text.split("\0").filter(Boolean);
}

export const GIT_DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
export const GIT_DEFAULT_TIMEOUT_MS = 60_000;

const ORDON_MANAGED_WORKTREE_ROOT_RE =
	/^(.*)[\\/](?:\.pi[\\/]ordon|\.ordon)[\\/](?:teams[\\/][^\\/]+[\\/])?(?:(?:worktrees|members[\\/][^\\/]+[\\/]worktrees)[\\/][^\\/]+|departments[\\/][^\\/]+[\\/]worktree)$/;
const WORKTREE_GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/m;

function isPathInsideDir(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"));
}

/**
 * Verify that a linked worktree's `.git` pointer, reverse `<gitDir>/gitdir` back-pointer, and
 * `<gitDir>/commondir` pointer have not been tampered with (e.g. redirected to an attacker-controlled
 * fake gitdir inside the writable worktree before host-side git commands run).
 *
 * Main repositories (regular `.git/` directory outside Ordon worktree paths) and non-git directories
 * pass cleanly; any symlinked `.git`, spoofed `.git/` inside a Ordon worktree path, or broken
 * bidirectional `gitdir`/`commondir` pointer fails closed.
 */
export function verifyLinkedWorktreeGitIntegrity(
	dir: string,
	options?: string | { expectedProjectRoot?: string; requireBackPointer?: boolean },
): { ok: true; gitDir?: string; commonGitDir?: string } | { ok: false; reason: string; reasonZh: string } {
	const expectedProjectRoot = typeof options === "string" ? options : options?.expectedProjectRoot;
	const requireBackPointer = typeof options === "string" ? true : options?.requireBackPointer !== false;
	let realDir: string;
	try {
		const abs = resolve(dir);
		if (!existsSync(abs)) return { ok: true };
		realDir = realpathSync.native(abs);
	} catch {
		return { ok: true };
	}

	const managedMatch = ORDON_MANAGED_WORKTREE_ROOT_RE.exec(realDir);
	const inferredRoot = expectedProjectRoot ?? managedMatch?.[1];
	const isManagedRoot = Boolean(expectedProjectRoot || managedMatch);
	const dotGit = join(realDir, ".git");
	let dotGitStat: ReturnType<typeof lstatSync>;
	try {
		dotGitStat = lstatSync(dotGit);
	} catch {
		return { ok: true };
	}

	if (dotGitStat.isSymbolicLink()) {
		return {
			ok: false,
			reason: `refused to run git: ${dotGit} is a symlink (possible gitdir tampering)`,
			reasonZh: `拒绝执行 git：${dotGit} 是符号链接（疑似 gitdir 被篡改）`,
		};
	}

	if (dotGitStat.isDirectory()) {
		if (isManagedRoot && inferredRoot && existsSync(join(inferredRoot, ".git"))) {
			return {
				ok: false,
				reason: `refused to run git: managed worktree ${realDir} has a .git directory instead of a linked-worktree pointer file`,
				reasonZh: `拒绝执行 git：受管工作树 ${realDir} 中的 .git 是目录而非工作树指针文件`,
			};
		}
		return { ok: true };
	}

	if (!dotGitStat.isFile()) {
		return {
			ok: false,
			reason: `refused to run git: ${dotGit} is neither a regular file nor directory`,
			reasonZh: `拒绝执行 git：${dotGit} 既不是普通文件也不是目录`,
		};
	}

	let content: string;
	try {
		content = readFileSync(dotGit, "utf8");
	} catch {
		return {
			ok: false,
			reason: `refused to run git: cannot read worktree pointer ${dotGit}`,
			reasonZh: `拒绝执行 git：无法读取工作树指针 ${dotGit}`,
		};
	}
	const match = WORKTREE_GITDIR_LINE_RE.exec(content);
	if (!match?.[1]) {
		return {
			ok: false,
			reason: `refused to run git: malformed gitdir pointer in ${dotGit}`,
			reasonZh: `拒绝执行 git：${dotGit} 中的 gitdir 指针格式无效`,
		};
	}

	let gitDirReal: string;
	try {
		const candidateAbs = resolve(realDir, match[1]);
		const st = lstatSync(candidateAbs);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			return {
				ok: false,
				reason: `refused to run git: worktree gitdir ${candidateAbs} must be a non-symlink directory`,
				reasonZh: `拒绝执行 git：工作树 gitdir ${candidateAbs} 必须是非符号链接目录`,
			};
		}
		gitDirReal = realpathSync.native(candidateAbs);
	} catch {
		return {
			ok: false,
			reason: `refused to run git: worktree gitdir in ${dotGit} cannot be resolved`,
			reasonZh: `拒绝执行 git：无法解析 ${dotGit} 指向的 worktree gitdir`,
		};
	}

	if (isPathInsideDir(realDir, gitDirReal)) {
		return {
			ok: false,
			reason: `refused to run git: worktree gitdir ${gitDirReal} lies inside the worktree itself`,
			reasonZh: `拒绝执行 git：工作树 gitdir ${gitDirReal} 位于工作树内部（疑似被篡改）`,
		};
	}

	const parentDir = dirname(gitDirReal);
	const expectedCommonGitDir = dirname(parentDir);
	// Submodule checkouts have `.git` pointing to `.git/modules/<name>` without a `worktrees/<id>` parent or `commondir`;
	// only validate linked-worktree `gitdir`/`commondir` back-pointers when inside `.../worktrees/<id>` or a managed worktree root.
	if (basename(parentDir) !== "worktrees") {
		if (isManagedRoot) {
			return {
				ok: false,
				reason: `refused to run git: managed worktree gitdir ${gitDirReal} is outside .git/worktrees/`,
				reasonZh: `拒绝执行 git：受管工作树 gitdir ${gitDirReal} 不在 .git/worktrees/ 下`,
			};
		}
		return { ok: true, gitDir: gitDirReal };
	}

	if (inferredRoot) {
		try {
			const rootGitPath = join(realpathSync.native(resolve(inferredRoot)), ".git");
			const rootGitSt = lstatSync(rootGitPath);
			if (!rootGitSt.isSymbolicLink() && rootGitSt.isDirectory()) {
				const rootGitReal = realpathSync.native(rootGitPath);
				if (expectedCommonGitDir !== rootGitReal) {
					return {
						ok: false,
						reason: `refused to run git: worktree gitdir ${gitDirReal} does not belong to repository ${rootGitReal}`,
						reasonZh: `拒绝执行 git：工作树 gitdir ${gitDirReal} 不属于主仓库 ${rootGitReal}`,
					};
				}
			}
		} catch {
			// Best-effort root validation when inferred root has no readable `.git` directory.
		}
	}

	try {
		const backPtrFile = join(gitDirReal, "gitdir");
		const backSt = lstatSync(backPtrFile);
		if (backSt.isSymbolicLink() || !backSt.isFile()) {
			return {
				ok: false,
				reason: `refused to run git: worktree back-pointer ${backPtrFile} is invalid`,
				reasonZh: `拒绝执行 git：工作树反向指针 ${backPtrFile} 无效`,
			};
		}
		const backRaw = readFileSync(backPtrFile, "utf8").trim();
		if (!backRaw) {
			return {
				ok: false,
				reason: `refused to run git: worktree back-pointer ${backPtrFile} is empty`,
				reasonZh: `拒绝执行 git：工作树反向指针 ${backPtrFile} 为空`,
			};
		}
		const backTargetDir = dirname(resolve(gitDirReal, backRaw));
		if (existsSync(backTargetDir)) {
			if (realpathSync.native(backTargetDir) !== realDir) {
				return {
					ok: false,
					reason: `refused to run git: worktree back-pointer ${backPtrFile} points to a different worktree (${backTargetDir}) instead of ${realDir}`,
					reasonZh: `拒绝执行 git：工作树反向指针 ${backPtrFile} 指向其他工作树（${backTargetDir}）而非 ${realDir}`,
				};
			}
		} else if (requireBackPointer) {
			return {
				ok: false,
				reason: `refused to run git: worktree back-pointer ${backPtrFile} does not point back to ${realDir}`,
				reasonZh: `拒绝执行 git：工作树反向指针 ${backPtrFile} 未回指 ${realDir}`,
			};
		}
	} catch {
		return {
			ok: false,
			reason: `refused to run git: failed to verify worktree back-pointer under ${gitDirReal}`,
			reasonZh: `拒绝执行 git：无法校验 ${gitDirReal} 下的工作树反向指针`,
		};
	}

	try {
		const commonPtrFile = join(gitDirReal, "commondir");
		const commonSt = lstatSync(commonPtrFile);
		if (commonSt.isSymbolicLink() || !commonSt.isFile()) {
			return {
				ok: false,
				reason: `refused to run git: worktree commondir ${commonPtrFile} is invalid`,
				reasonZh: `拒绝执行 git：工作树 commondir ${commonPtrFile} 无效`,
			};
		}
		const commonRaw = readFileSync(commonPtrFile, "utf8").trim();
		const commonReal = commonRaw ? realpathSync.native(resolve(gitDirReal, commonRaw)) : "";
		if (!commonReal || commonReal !== expectedCommonGitDir || isPathInsideDir(realDir, commonReal)) {
			return {
				ok: false,
				reason: `refused to run git: worktree commondir ${commonPtrFile} does not resolve to ${expectedCommonGitDir}`,
				reasonZh: `拒绝执行 git：工作树 commondir ${commonPtrFile} 未指向 ${expectedCommonGitDir}`,
			};
		}
	} catch {
		return {
			ok: false,
			reason: `refused to run git: failed to verify worktree commondir under ${gitDirReal}`,
			reasonZh: `拒绝执行 git：无法校验 ${gitDirReal} 下的 commondir`,
		};
	}

	return { ok: true, gitDir: gitDirReal, commonGitDir: expectedCommonGitDir };
}

/**
 * Run one git command in an arbitrary directory without invoking a shell.
 * With `allowFail` a non-zero exit returns `ok: false`.
 */
export function git(cwd: string, args: string[], allowFail = true): GitOutcome {
	const integrity = verifyLinkedWorktreeGitIntegrity(cwd, { requireBackPointer: false });
	if (!integrity.ok) {
		if (!allowFail) throw new Error(integrity.reason);
		return { ok: false, stdout: "", stderr: integrity.reason };
	}
	const gitEnvExtras = {
		GIT_EDITOR: "true",
		GIT_SEQUENCE_EDITOR: "true",
		GIT_TERMINAL_PROMPT: "0",
	};
	try {
		// Linked member worktrees always neutralize `core.fsmonitor` and `core.hooksPath` via `GIT_CONFIG_COUNT`
		// so tampered worktree metadata cannot execute host hooks while keeping `argv[1]` untouched and preserving
		// main-repository hooks (e.g. `git worktree add` post-checkout validation). Both linked and main-repo calls
		// disable `maintenance.autoDetach` / `gc.autoDetach` so automated commits/merges never daemonize detached
		// `git maintenance` processes.
		const env = integrity.gitDir
			? safeHostGitEnv(process.env, gitEnvExtras)
			: sanitizedGitEnv(process.env, {
					...gitEnvExtras,
					GIT_CONFIG_COUNT: "2",
					GIT_CONFIG_KEY_0: "maintenance.autoDetach",
					GIT_CONFIG_VALUE_0: "false",
					GIT_CONFIG_KEY_1: "gc.autoDetach",
					GIT_CONFIG_VALUE_1: "false",
				});
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: GIT_DEFAULT_MAX_BUFFER,
			timeout: GIT_DEFAULT_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "pipe"],
			env,
		});
		return { ok: true, stdout: stripFinalNewline(stdout), stderr: "" };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; message?: string; status?: number | null; code?: string };
		if (!allowFail) throw new Error(`git ${args.join(" ")} failed: ${(e.stderr ?? e.message ?? "").trim()}`);
		return {
			ok: false,
			stdout: stripFinalNewline(e.stdout ?? ""),
			stderr: (e.stderr ?? e.message ?? "").trim(),
			status: typeof e.status === "number" ? e.status : undefined,
			errorCode: typeof e.code === "string" ? e.code : undefined,
		};
	}
}

/**
 * Report dirty project files (excluding Ordon state directories) via `-z` porcelain status.
 */
export function dirtyProjectFiles(root: string, limit = 10): { ok: boolean; files: string[]; more: number } {
	const status = git(root, ["status", "--porcelain", "-z", "-uall", "--", ...PROJECT_PATHS]);
	if (!status.ok) return { ok: false, files: [], more: 0 };
	const raw = status.stdout;
	if (!raw) return { ok: true, files: [], more: 0 };
	const parts = raw.split("\0");
	const found: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry || entry.length < 4) continue;
		const code = entry.slice(0, 2);
		const file = entry.slice(3);
		if (code.includes("R") || code.includes("C")) i += 1;
		if (file) found.push(file);
	}
	return { ok: true, files: found.slice(0, limit), more: Math.max(0, found.length - limit) };
}

/** Marker prefix for listing untracked ignored files that an incoming merge/replay would overwrite. */
const IGNORED_OVERWRITE_BATCH = 200;

/**
 * List untracked ignored files in `targetDir` whose paths are changed by `rightRef` relative to the merge base
 * with `leftRef`. Git's default merge/cherry-pick overwrite-ignore behavior silently replaces these local files,
 * so callers use this read-only probe to refuse the operation before touching the target checkout.
 *
 * Paths are matched against the exact leaf paths changed on the source side (never `git status`), preserving
 * raw bytes and supporting ignored files nested inside ignored directories.
 */
export function ignoredLocalOverwritePaths(
	targetDir: string,
	leftRef: string,
	rightRef: string,
	options: { mergeBase?: string } = {},
): { ok: boolean; files: string[]; error?: string } {
	let base = options.mergeBase?.trim();
	if (!base) {
		const mergeBase = git(targetDir, ["merge-base", leftRef, rightRef]);
		base = mergeBase.ok ? mergeBase.stdout.trim() : "";
		if (!base) {
			return { ok: false, files: [], error: mergeBase.stderr || "cannot determine merge base" };
		}
	}
	const diff = git(targetDir, [
		"diff",
		"--name-only",
		"--diff-filter=ACMRT",
		"--no-renames",
		"-z",
		base,
		rightRef,
		"--",
		...PROJECT_PATHS,
	]);
	if (!diff.ok) {
		return { ok: false, files: [], error: diff.stderr || "cannot list incoming changed paths" };
	}
	const incoming = splitNul(diff.stdout);
	if (incoming.length === 0) return { ok: true, files: [] };
	const incomingSet = new Set(incoming);
	// Include ancestor paths too: an ignored local file `foo` conflicts with an incoming `foo/bar` (Git replaces
	// the file with a directory), while unrelated files inside an ignored directory are filtered out below.
	const candidates = new Set<string>();
	for (const path of incoming) {
		const segments = path.split("/");
		for (let i = 1; i < segments.length + 1; i++) {
			const prefix = segments.slice(0, i).join("/");
			if (prefix) candidates.add(prefix);
		}
	}
	const candidateList = [...candidates];
	const found = new Set<string>();
	for (let i = 0; i < candidateList.length; i += IGNORED_OVERWRITE_BATCH) {
		const batch = candidateList.slice(i, i + IGNORED_OVERWRITE_BATCH);
		const listed = git(targetDir, [
			"--literal-pathspecs",
			"ls-files",
			"--others",
			"--ignored",
			"--exclude-standard",
			"-z",
			"--",
			...batch,
		]);
		if (!listed.ok) {
			return { ok: false, files: [], error: listed.stderr || "cannot list ignored local files" };
		}
		for (const path of splitNul(listed.stdout)) {
			// Exact match covers an ignored local file at the incoming path or at an ancestor of an incoming path.
			if (candidates.has(path)) {
				found.add(path);
				continue;
			}
			// Reverse conflict: the incoming path is a file that would replace a local directory containing ignored
			// files (e.g. ignored `foo/bar` vs incoming file `foo`). Same-directory additions (`foo/other`) stay safe.
			let slash = path.lastIndexOf("/");
			while (slash > 0) {
				if (incomingSet.has(path.slice(0, slash))) {
					found.add(path);
					break;
				}
				slash = path.lastIndexOf("/", slash - 1);
			}
		}
	}
	return { ok: true, files: [...found].sort() };
}

function resolveWorktreeGitDirFast(root: string): string | undefined {
	if (!root) return undefined;
	const dotGit = join(root, ".git");
	try {
		const st = statSync(dotGit);
		if (st.isDirectory()) return dotGit;
		if (st.isFile()) {
			const content = readRegularFileSync(dotGit);
			if (content === undefined) return undefined;
			const match = /^gitdir:\s*(.+)$/im.exec(content);
			const raw = match?.[1]?.trim();
			if (raw) return isAbsolute(raw) ? raw : resolve(root, raw);
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * Zero-subprocess filesystem check for an unfinished Git conflict/operation marker inside a repo or linked worktree.
 */
export function fastWorktreeConflictMarker(root: string): string | undefined {
	const gitDir = resolveWorktreeGitDirFast(root);
	if (!gitDir) return undefined;
	if (existsSync(join(gitDir, "MERGE_HEAD"))) return "MERGE_HEAD";
	if (existsSync(join(gitDir, "rebase-merge"))) return "rebase-merge";
	if (existsSync(join(gitDir, "rebase-apply"))) {
		return existsSync(join(gitDir, "rebase-apply", "applying")) && !existsSync(join(gitDir, "rebase-apply", "rebasing"))
			? "git-am"
			: "rebase-apply";
	}
	if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) return "CHERRY_PICK_HEAD";
	if (existsSync(join(gitDir, "REVERT_HEAD"))) return "REVERT_HEAD";
	if (existsSync(join(gitDir, "sequencer", "todo"))) return "sequencer";
	return undefined;
}

function unmergedFiles(root: string): string[] {
	const listed = git(root, ["diff", "--name-only", "--diff-filter=U", "-z"]);
	return listed.ok ? splitNul(listed.stdout) : [];
}

function markerExists(root: string, name: string): boolean {
	const located = git(root, ["rev-parse", "--git-path", name]);
	const gitPath = located.ok ? located.stdout.trim() : "";
	return Boolean(gitPath) && existsSync(resolve(root, gitPath));
}

function sequencerKind(root: string): "cherry-pick" | "revert" | undefined {
	const located = git(root, ["rev-parse", "--git-path", "sequencer/todo"]);
	const todoPath = located.ok ? located.stdout.trim() : "";
	if (!todoPath) return undefined;
	let todo: string | undefined;
	try {
		todo = readRegularFileSync(resolve(root, todoPath));
	} catch {
		return undefined;
	}
	if (todo === undefined) return undefined;
	for (const line of todo.split("\n")) {
		const verb = line.trim().split(/\s+/)[0];
		if (verb === "pick") return "cherry-pick";
		if (verb === "revert") return "revert";
	}
	return undefined;
}

/** Whether the directory sits on an unfinished Git operation, and which kind. */
export function pendingState(root: string): PendingState | undefined {
	const gitDir = resolveWorktreeGitDirFast(root);
	if (gitDir) {
		const hasMerge = existsSync(join(gitDir, "MERGE_HEAD"));
		const hasSquash = !hasMerge && existsSync(join(gitDir, "SQUASH_MSG"));
		const hasRebaseMerge = !hasMerge && existsSync(join(gitDir, "rebase-merge"));
		const hasRebaseApply = !hasMerge && !hasRebaseMerge && existsSync(join(gitDir, "rebase-apply"));
		const hasCherryPick = !hasMerge && !hasRebaseMerge && !hasRebaseApply && existsSync(join(gitDir, "CHERRY_PICK_HEAD"));
		const hasRevert =
			!hasMerge && !hasRebaseMerge && !hasRebaseApply && !hasCherryPick && existsSync(join(gitDir, "REVERT_HEAD"));
		const todoPath = join(gitDir, "sequencer", "todo");
		const hasSequencer =
			!hasMerge &&
			!hasRebaseMerge &&
			!hasRebaseApply &&
			!hasCherryPick &&
			!hasRevert &&
			existsSync(todoPath);
		const conflicting = unmergedFiles(root);
		if (hasMerge) return { kind: "merge", conflicting };
		if (hasSquash && conflicting.length > 0) return { kind: "squash", conflicting };
		if (hasRebaseMerge) return { kind: "rebase", conflicting };
		if (hasRebaseApply) {
			if (existsSync(join(gitDir, "rebase-apply", "applying")) && !existsSync(join(gitDir, "rebase-apply", "rebasing"))) {
				return { kind: "am", conflicting };
			}
			return { kind: "rebase", conflicting };
		}
		if (hasCherryPick) return { kind: "cherry-pick", conflicting };
		if (hasRevert) return { kind: "revert", conflicting };
		if (hasSequencer) {
			let todo: string | undefined;
			try {
				todo = readRegularFileSync(todoPath);
			} catch {
				todo = undefined;
			}
			if (todo !== undefined) {
				for (const line of todo.split("\n")) {
					const verb = line.trim().split(/\s+/)[0];
					if (verb === "pick") return { kind: "cherry-pick", conflicting };
					if (verb === "revert") return { kind: "revert", conflicting };
				}
			}
		}
		if (conflicting.length) return { kind: "unmerged", conflicting };
		return undefined;
	}
	const conflicting = unmergedFiles(root);
	if (markerExists(root, "MERGE_HEAD")) return { kind: "merge", conflicting };
	if (markerExists(root, "SQUASH_MSG") && conflicting.length > 0) return { kind: "squash", conflicting };
	if (markerExists(root, "rebase-merge")) return { kind: "rebase", conflicting };
	if (markerExists(root, "rebase-apply")) {
		if (markerExists(root, "rebase-apply/applying") && !markerExists(root, "rebase-apply/rebasing")) {
			return { kind: "am", conflicting };
		}
		return { kind: "rebase", conflicting };
	}
	if (markerExists(root, "CHERRY_PICK_HEAD")) return { kind: "cherry-pick", conflicting };
	if (markerExists(root, "REVERT_HEAD")) return { kind: "revert", conflicting };
	const sequencer = sequencerKind(root);
	if (sequencer) return { kind: sequencer, conflicting };
	if (conflicting.length) return { kind: "unmerged", conflicting };
	return undefined;
}

const PENDING_LABEL: Record<PendingState["kind"], BilingualMessage> = {
	merge: {
		en: "has an unfinished merge (state left behind by a previous merge conflict)",
		zh: "有未完成的合并（上次合并冲突留下的现场）",
	},
	squash: {
		en: "has an unfinished squash merge (state left behind by a previous squash conflict)",
		zh: "有未完成的压缩合并（上次 squash 合并冲突留下的现场）",
	},
	rebase: {
		en: "has an unfinished rebase (the previous rebase never finished)",
		zh: "有未完成的 rebase（上次 rebase 未完成）",
	},
	am: {
		en: "has an unfinished git am (state left behind by a previous patch conflict)",
		zh: "有未完成的 git am（上次打补丁冲突留下的现场）",
	},
	"cherry-pick": {
		en: "has an unfinished cherry-pick (state left behind by a previous pick conflict)",
		zh: "有未完成的 cherry-pick（上次挑拣冲突留下的现场）",
	},
	revert: {
		en: "has an unfinished revert (state left behind by a previous revert conflict)",
		zh: "有未完成的 revert（上次回退冲突留下的现场）",
	},
	unmerged: {
		en: "still has unmerged entries in the index (cannot tell whether a merge, rebase or cherry-pick left them)",
		zh: "索引里还有未合并的条目（看不出是 merge、rebase 还是 cherry-pick 留下的）",
	},
};

const ABORT_COMMAND: Record<Exclude<PendingState["kind"], "unmerged">, string> = {
	merge: "git merge --abort",
	squash: "git reset --merge",
	rebase: "git rebase --abort",
	am: "git am --abort",
	"cherry-pick": "git cherry-pick --abort",
	revert: "git revert --abort",
};

function abortHint(root: string, kind: PendingState["kind"]): BilingualMessage {
	if (kind === "unmerged") {
		return {
			en: "Run git status first to see what left these unmerged entries, resolve them, then retry the merge (the origin is unclear, so no abort command is suggested here).",
			zh: "建议先执行 git status 看清这些未合并条目的来源，处理完再重试合并（类型拿不准，这里不替你猜 abort 参数）。",
		};
	}
	const command = `${shellJoin(["cd", root])} && ${ABORT_COMMAND[kind]}`;
	return {
		en: `Run ${command} (or resolve it by hand after git status), then retry the merge.`,
		zh: `建议先执行 ${command}（或用 git status 看清后手工解决），再重试合并。`,
	};
}

const MAIN_DIRECTORY_LABEL: BilingualMessage = { en: "the main directory", zh: "主目录" };

export function pendingReason(
	root: string,
	state: PendingState,
	producedNow: boolean,
	detail?: string,
	isolation?: IsolationCommit,
	where: BilingualMessage = MAIN_DIRECTORY_LABEL,
): BilingualMessage {
	const filesEn = state.conflicting.length
		? `\nconflicting files:\n${state.conflicting.map((file) => `- ${file}`).join("\n")}`
		: "";
	const filesZh = state.conflicting.length ? `\n冲突文件：\n${state.conflicting.map((file) => `- ${file}`).join("\n")}` : "";
	const markedEn =
		state.kind === "merge"
			? ` (${where.en} ${root} is stopped at MERGE_HEAD)`
			: state.kind === "squash"
				? ` (${where.en} ${root} is stopped at SQUASH_MSG)`
				: ` (${where.en} ${root})`;
	const markedZh =
		state.kind === "merge"
			? `（${where.zh} ${root} 停在 MERGE_HEAD）`
			: state.kind === "squash"
				? `（${where.zh} ${root} 停在 SQUASH_MSG）`
				: `（${where.zh} ${root}）`;
	const hint = abortHint(root, state.kind);
	if (producedNow) {
		const headlineEn = state.conflicting.length
			? `this merge hit conflicts; the state was kept${markedEn}`
			: `the merge did not finish; Git left the state behind${markedEn}`;
		const headlineZh = state.conflicting.length ? `本次合并产生冲突，已保留现场${markedZh}` : `合并未完成，Git 已留下现场${markedZh}`;
		const isoLabel = isolation?.message || `ordon: ${isolation?.taskId ?? ""}`;
		const isoNoteEn = isolation
			? isolation.committed
				? `the changes were committed in the isolation directory as ${isoLabel} (not merged)`
				: "the isolation directory had no uncommitted changes (no new commit)"
			: "";
		const isoNoteZh = isolation
			? isolation.committed
				? `已在隔离目录把改动提交为 ${isoLabel}（未合并）`
				: "隔离目录本来就没有未提交改动（未产生新提交）"
			: "";
		const isoEn = isoNoteEn ? `${isoNoteEn}. ` : "";
		const isoZh = isoNoteZh ? `${isoNoteZh}。` : "";
		return {
			en: `${headlineEn}. ${isoEn}Nothing was aborted for you and no conflicting content in the main directory was touched. ${hint.en}${filesEn}\nraw output: ${detail ?? "merge failed"}`,
			zh: `${headlineZh}。${isoZh}没有替你 abort，也没有改动主目录的冲突内容。${hint.zh}${filesZh}\n原始信息：${detail ?? "merge failed"}`,
		};
	}
	return {
		en: `${where.en} ${PENDING_LABEL[state.kind].en}. Nothing was changed in ${where.en} and no merge was attempted. ${filesEn}\n${hint.en}`,
		zh: `${where.zh}${PENDING_LABEL[state.kind].zh}。本次没有对${where.zh}做任何改动，也没有尝试合并。${filesZh}\n${hint.zh}`,
	};
}

export function pendingReasonPair(
	root: string,
	state: PendingState,
	producedNow: boolean,
	detail?: string,
	isolation?: IsolationCommit,
	where?: BilingualMessage,
): { reason: string; reasonZh: string } {
	const pair = pendingReason(root, state, producedNow, detail, isolation, where);
	return { reason: pair.en, reasonZh: pair.zh };
}

/** Detect whether the directory sits in an unfinished git operation (MERGE_HEAD / rebase-merge / rebase-apply / CHERRY_PICK_HEAD / unmerged). */
export function pendingGitState(root: string): { kind: PendingState["kind"]; reason: string; conflicting: string[] } | undefined {
	const state = pendingState(root);
	if (!state) return undefined;
	const reason = pendingReason(root, state, false);
	return { kind: state.kind, reason: reason.en, conflicting: state.conflicting };
}

export type WorktreeLandingStrategy = "squash" | "no-ff" | "linear";
export type WorktreeLandingScope = "branch" | "unit";

/**
 * Deterministic provenance receipt written onto `worktree-index/<slug>.json` whenever a controlled
 * merge (`squash`, `no-ff`, or `linear`) lands commits on a target branch while the source worktree
 * stays open (`keepWorktree: true`, selective `units`, incremental merge, or kept for `ignoredArtifacts`).
 */
export interface WorktreeLandingRecord {
	unitId: string;
	/** Full commit SHA on the source branch that landed. */
	sourceCommit: string;
	/** Target branch name (e.g. `master` or parent department branch). */
	targetBranch: string;
	/** Full commit SHA created on the target branch. */
	targetCommit: string;
	/** Optional Git tree SHA of the target commit (`targetCommit^{tree}`). */
	targetTree?: string;
	strategy: WorktreeLandingStrategy;
	/** `"branch"` for whole-branch merges; `"unit"` for per-unit linear merges. */
	scope?: WorktreeLandingScope;
	at: number;
}

export const MAX_WORKTREE_LANDINGS = 200;
const GIT_OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export function sanitizeWorktreeLandings(raw: unknown): WorktreeLandingRecord[] {
	if (!Array.isArray(raw)) return [];
	const out: WorktreeLandingRecord[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Partial<WorktreeLandingRecord>;
		const unitId = typeof rec.unitId === "string" ? rec.unitId.trim() : "";
		const sourceCommit = typeof rec.sourceCommit === "string" ? rec.sourceCommit.trim().toLowerCase() : "";
		const targetBranch = typeof rec.targetBranch === "string" ? rec.targetBranch.trim() : "";
		const targetCommit = typeof rec.targetCommit === "string" ? rec.targetCommit.trim().toLowerCase() : "";
		const targetTree = typeof rec.targetTree === "string" ? rec.targetTree.trim().toLowerCase() : "";
		const strategy = rec.strategy;
		const scope = rec.scope === "branch" || rec.scope === "unit" ? rec.scope : undefined;
		const at = typeof rec.at === "number" && Number.isFinite(rec.at) ? rec.at : 0;
		if (
			!unitId ||
			!targetBranch ||
			!GIT_OID_RE.test(sourceCommit) ||
			!GIT_OID_RE.test(targetCommit) ||
			(strategy !== "squash" && strategy !== "no-ff" && strategy !== "linear")
		) {
			continue;
		}
		const key = `${scope ?? (strategy === "linear" ? "unit" : "branch")}:${unitId}:${sourceCommit}:${targetCommit}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			unitId,
			sourceCommit,
			targetBranch,
			targetCommit,
			...(targetTree && GIT_OID_RE.test(targetTree) ? { targetTree } : {}),
			strategy,
			...(scope ? { scope } : {}),
			at,
		});
	}
	if (out.length > MAX_WORKTREE_LANDINGS) {
		return out.slice(-MAX_WORKTREE_LANDINGS);
	}
	return out;
}

/**
 * Zero-side-effect check for whether merging `branchCommit` onto `targetCommit` produces a tree
 * identical to `targetCommit^{tree}` (meaning `branchCommit` has zero net content delta left to land
 * on `targetCommit`, even if `targetCommit` has moved ahead on unrelated files).
 *
 * Returns `"equivalent"` only when `git merge-tree --write-tree` exits 0 AND its tree SHA matches
 * `targetCommit^{tree}`, `"different"` when a clean merge produces a different tree or conflicts,
 * and `"unknown"` when git probes themselves fail.
 */
export function probeBranchTreeEquivalence(
	cwd: string,
	targetCommit: string,
	branchCommit: string,
): "equivalent" | "different" | "unknown" {
	const targetTreeRes = git(cwd, ["rev-parse", "--verify", "--quiet", `${targetCommit}^{tree}`]);
	if (!targetTreeRes.ok) return "unknown";
	const targetTree = targetTreeRes.stdout.trim();
	if (!targetTree) return "unknown";
	const mergeTree = git(cwd, ["merge-tree", "--write-tree", targetCommit, branchCommit]);
	if (mergeTree.ok) {
		const mergedTree = mergeTree.stdout.split(/\r?\n/)[0]?.trim() ?? "";
		if (!mergedTree) return "unknown";
		return mergedTree === targetTree ? "equivalent" : "different";
	}
	// Exit status 1 from `git merge-tree --write-tree` specifically signals merge conflicts (not equivalent).
	// Any other status (missing git, bad object, dubious ownership) fails closed as "unknown".
	if (mergeTree.status === 1) return "different";
	return "unknown";
}
