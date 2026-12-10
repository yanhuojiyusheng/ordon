import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	DEFAULT_TEAM,
	LEGACY_STEWARD_DIR,
	normalizeTeamName,
	STEWARD_DIR,
	STEWARD_LOCK_DIR,
	stewardPaths,
	stewardRoot,
	teamExists,
	teamStateDirs,
} from "../project/paths.js";
import { acquireProjectLock, ProjectBusyError, withStateLock, withWorktreeLockRegistry } from "../project/lock.js";
import { writeJsonAtomic } from "../team/team.js";
import { clipText } from "./report.js";
import { shellJoin } from "./readonly.js";

const STATE_PATHS = [STEWARD_DIR, STEWARD_LOCK_DIR, LEGACY_STEWARD_DIR];
/**
 * 状态目录的完整匹配规则：顶层保留 literal（语义与历史一致），另加一条**文件级** glob
 * 覆盖任意深度的同名目录（子目录 cwd 下的 `pkg/.pi/steward/`、`pkg/a/.steward/` 等）。
 *
 * 匹配规则必须收成**文件级**（glob 末尾再跟一段 `**` 通配文件名）；只写到目录级的写法
 * 挡不住已跟踪文件，`git status` 仍会漏出 `M pkg/a/.pi/steward/team.json`（实测）。
 */
// 正向匹配用："分支里是否含 Steward 状态提交" 的历史守卫也会查嵌套路径（mergeWorktree）。
const STATE_PATHSPECS = [...STATE_PATHS.map((path) => `:(top,literal)${path}`), ...STATE_PATHS.map((path) => `:(top,glob)**/${path}/**`)];
// 合并时参与提交的项目路径：全部路径 + 排除 Steward 状态目录。
// 排除项不能用 `:(top,exclude,literal)`：literal 会把顶层状态目录当成「用户显式点名」的路径，
// 而它通常正被 `.gitignore` 忽略（本仓就忽略了 `.pi/`），于是 `git add -A -- . ...` 直接报
// `The following paths are ignored by one of your .gitignore files: .pi`，整次 merge 失败。
// 改用 exclude + glob 的目录级与内容级两条路径：通配前缀同时覆盖顶层与任意深度的同名目录，
// 且不会触发「显式点名忽略路径」的报错；`.pi/other` 这类非状态内容照旧可提交。
const PROJECT_PATHS = [
	".",
	...STATE_PATHS.flatMap((path) => [`:(top,exclude,glob)**/${path}`, `:(top,exclude,glob)**/${path}/**`]),
];
/** 依赖目录里的东西每条 worktree 都有，列进回执只会把真正的交付物淹掉。 */
const DEPENDENCY_PATHSPECS = [":(top,exclude,literal)node_modules", ":(top,exclude,glob)**/node_modules/**"];
/** 回执里最多点名几个被忽略的交付物，其余只报条数。 */
const IGNORED_DELIVERY_LIMIT = 10;

/**
 * 并行写任务的 git worktree 隔离。
 *
 * 为什么要有它：多个成员同时跑在**同一个工作目录**里（`src/rack/AGENTS.md` 里那条
 * 「只读是约定，不是沙箱」的后果之二），两个写任务互相踩对方的半成品 diff，boss 收了一堆
 * 报告却分不清哪行是谁改的。给每个写任务一份独立的 checkout，各自提交，再按顺序合回当前分支。
 *
 * 三条硬约束（验收标准的一部分）：
 * 1. **不静默覆盖**：主目录有未提交改动时不动它，也不自动 stash —— 手工建（`allowDirty` 缺省）
 *    直接拒绝并说清原因；并行派活传 `allowDirty: true`，每份 worktree 从 HEAD 切出，
 *    主目录的未提交改动留在原处；
 * 2. **冲突保留现场**：合并失败不 abort，worktree 和小分支都留着，等 boss 处理；
 * 3. **单一写者**：非 git 仓库、或只有一个人干活时不做隔离，照旧用主目录（隔离本身有代价：
 *    多一份 checkout、成员看不到主目录的新提交，别为省事就全开）。
 */

/** 一条 git 命令的结论：命令本身跑不起来（没装 git）也算失败，不抛。 */
export interface GitOutcome {
	ok: boolean;
	stdout: string;
	stderr: string;
}

export interface WorktreeRecord {
	taskId: string;
	/** Git 仓库根目录（所有 git 命令在此执行）。 */
	root: string;
	/** Steward 状态锚定根目录（单仓时等于 root；monorepo 子目录启动时等于 cwd，用于对齐锁与状态目录）。 */
	stateRoot?: string;
	/** 隔离出来的那个 checkout。 */
	path: string;
	/** 隔离期间的临时分支名。 */
	branch: string;
	/** 创建时的主分支；旧 checkout 没有记录时为空。 */
	base: string;
	/** 创建时的提交，预览不受主分支后续提交影响。 */
	baseCommit?: string;
	createdAt: number;
	/** 执行该隔离任务的成员 name（供归属与权限校验）。 */
	owner?: string;
	/** 所属部门名（空串表示直属 boss；旧记录缺省时为 undefined）。 */
	department?: string;
	/** 派活人（`boss` 或成员 name）。 */
	assigner?: string;
	/** 工作树类型：`"department"` 为部门主分支工作树，`"task"`（或缺省）为任务隔离工作树。 */
	kind?: "task" | "department";
	/** 嵌套集成目标目录（如父部门工作树路径）；缺省表示直接合入根仓库 `root`。 */
	parentPath?: string;
	/** 嵌套父工作树标识（如父部门主分支的 `dept-*` id）。 */
	parentTaskId?: string;
}

export interface WorktreeValidity {
	/** `true` = 仍有未合入/未提交改动/被忽略交付物（或状态无法确认），必须保留；`false` = 空或已合入或目录已失效，可安全清理。 */
	valid: boolean;
	reason: string;
	exists: boolean;
	dirty: boolean;
	aheadCommits: number;
	/**
	 * `true` = 基线无法判定（缺基线记录或目录已不存在但基线未知），「无法确认」而非「确有未合入内容」。
	 *
	 * 调用方据此选文案时**必须读这个结构化字段**，不得再匹配 `reason` 里的自然语言：
	 * 文案随时可能本地化/改写，字符串匹配会让判据静默失效。
	 */
	unknownBaseline?: boolean;
	/** 该 reason 的迁移前中文原文（`reason` 已英文化；只允许命令路径读取，模型侧取 `reason`）。 */
	reasonZh?: string;
}

/** 同一个回执的英/中一对：`en` 给模型，`zh` 是迁移前中文原文逐字（只给命令路径）。 */
export interface BilingualMessage {
	en: string;
	zh: string;
}

/**
 * 抛给调用方的错误：`message` 为英文，`messageZh` 保留迁移前中文原文。
 *
 * 模型侧只序列化 `message`；`/steward` 命令路径与人工排查可以读 `messageZh` 还原中文原话。
 */
export class WorktreeError extends Error {
	readonly messageZh: string;
	constructor(en: string, zh: string) {
		super(en);
		this.name = "WorktreeError";
		this.messageZh = zh;
	}
}

/**
 * 只删掉 Git 输出的末尾换行，不做 `trim()`。
 *
 * `trim()` 会吃掉 `-z` 输出里**首个**文件名的前导空格：`git ls-files -z` 吐出的
 * ` ignored.txt \0` 被裁成 `ignored.txt`，路径就此失真、`existsSync` 也找不到它。
 */
function stripFinalNewline(text: string): string {
	// POSIX 路径的末尾可能本来就有回车，只消费 Git 加上的 LF。
	return text.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

/**
 * 路径自身是否存在（不跟随符号链接）。
 *
 * `existsSync` 会跟随链接：被忽略的交付物若是一条断链（`release-link -> missing`），
 * Git 明明列出来了，`existsSync` 却返回 false，于是判定「没有交付物」、worktree 被清掉。
 * 用 `lstat` 看目录项本身，断链也算存在，交给用户处理。
 */
function listedPathMayExist(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// Git 列出了该路径，权限或 I/O 错误时不能确认它已消失。
		return true;
	}
}

/** 解析 `-z` 输出：按 NUL 切分，保留路径的原始字节形态（前导/尾随空格、中文都不动）。 */
function splitNul(text: string): string[] {
	return text.split("\0").filter(Boolean);
}

/**
 * 在任意目录里跑一条 git 命令。
 *
 * 不用 shell：分支名与路径都来自调用方拼进来的字符串，走 shell 会有注入面。
 * `allowFail` 时非零退出也按 `ok:false` 返回（校验「是不是 git 仓库」全靠这个）。
 */
export function git(cwd: string, args: string[], allowFail = true): GitOutcome {
	try {
		const stdout = execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			// 合并/提交都可能要写索引：不要让编辑器或 GIT_DIR 之类的环境把它带偏。
			env: { ...process.env, GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0" },
		});
		return { ok: true, stdout: stripFinalNewline(stdout), stderr: "" };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; message?: string };
		if (!allowFail) throw new Error(`git ${args.join(" ")} failed: ${(e.stderr ?? e.message ?? "").trim()}`);
		return { ok: false, stdout: stripFinalNewline(e.stdout ?? ""), stderr: (e.stderr ?? e.message ?? "").trim() };
	}
}

/** 这个目录是不是 git 仓库的工作树根（子目录里跑也可以，返回 `--show-toplevel`）。 */
export function repoRoot(dir: string): string | undefined {
	const result = git(dir, ["rev-parse", "--show-toplevel"]);
	return result.ok ? result.stdout || undefined : undefined;
}

/** 当前分支名；detached HEAD 或缺仓库时 undefined（没有基线就没法合并回来）。 */
export function currentBranch(dir: string): string | undefined {
	const result = git(dir, ["symbolic-ref", "HEAD"]);
	return result.ok && result.stdout.startsWith("refs/heads/") ? result.stdout.slice("refs/heads/".length) : undefined;
}

/**
 * 主目录里有没有未提交的改动。
 *
 * 只看「已跟踪文件的改动」(`--untracked-files=no`)：隔离期间主目录新增的 `.pi/` 之类的
 * 未跟踪文件不该被当成冲突（它们在 `.gitignore` 里，也不参与合并）。
 */
export function isDirty(dir: string): boolean {
	const result = git(dir, ["status", "--porcelain", "--untracked-files=no"]);
	if (!result.ok) return false;
	return result.stdout.trim().length > 0;
}

/** 需要几个写者才值得隔离：两个及以上同时改，一个人才不会踩到自己。 */
export const MIN_PARALLEL_WRITERS = 2;

/** 写任务的工作目录（隔离前的现状）：主目录。 */
export const MAIN_DIR = "";

/**
 * 判断会不会有并行写、要不要开隔离。
 *
 * - 非 git 仓库（或 detached HEAD）→ 不隔离，回退主目录：
 *   没有基线就没有「合并回来」这回事，硬开只会让成员在一个不能提交的地方改文件。
 * - 同时只有一个写者 → 不隔离：多一份 checkout 只是让成员看不见 boss 刚提交的东西。
 */
export function needsIsolation(input: {
	root: string;
	/** 是否有另一个成员的写任务待开工或正在执行。 */
	hasWriter?: boolean;
}): { isolation: boolean; reason: string; reasonZh?: string; repo?: string; branch?: string } {
	const repo = repoRoot(input.root);
	if (!repo) {
		return {
			isolation: false,
			reason: "not a git repository: write tasks stay in the main directory (isolation costs a checkout, and a non-git repo has no baseline to merge back)",
			reasonZh: "不是 git 仓库：写任务照旧在主目录跑（隔离有代价，非 git 仓库没有基线可合）",
		};
	}
	const branch = currentBranch(repo);
	if (!branch) {
		return {
			isolation: false,
			reason: "HEAD is detached: there is no branch to merge back to, so write tasks stay in the main directory",
			reasonZh: "HEAD 处于 detached 状态：没有分支可合并回，写任务照旧在主目录跑",
			repo,
		};
	}
	if (!input.hasWriter) {
		return {
			isolation: false,
			reason: "only one write task right now: run it in the main directory instead of opening an extra checkout",
			reasonZh: "当前只有一个写任务：直接在 main 目录跑，不必多开一份 checkout",
			repo,
			branch,
		};
	}
	return {
		isolation: true,
		reason: `parallel write tasks: isolated in a temporary worktree (baseline branch ${branch})`,
		reasonZh: `并行写任务：在临时 worktree 里隔离（基线分支 ${branch}）`,
		repo,
		branch,
	};
}

/** 分支名与目录名里的任务 id：只留 `[A-Za-z0-9._-]`，防路径穿越。 */
function slug(taskId: string): string {
	const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, "-");
	return cleaned.replace(/^[-.]+/, "").slice(0, 64) || "task";
}

const ASCII_DEPT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CLAIM_ARTIFACT_RE = /\.claim(?:\.(?:stale|pruned)\.[^/\\]+)?$/;

/** 严格匹配 `createWorktree` 产生的 `.claim` / `.claim.stale.*` / `.claim.pruned.*` 占位文件，避免误伤含 `.claim` 子串的真实工作树目录。 */
function isClaimArtifactName(entry: string): boolean {
	return CLAIM_ARTIFACT_RE.test(entry);
}

/**
 * 为部门主分支工作树生成稳定、无碰撞、纯 ASCII 且合法的 git 分支 taskId（同时用作目录名、分支后缀与锁名）。
 * 纯小写 ASCII 短部门名保持可读（如 `dept-eng`）；含大写（防 macOS/Windows 大小写不敏感文件系统碰撞）、
 * 非 ASCII、特殊字符、`.claim` 占位子串或 git 禁用的分支名形态（`..`、末尾 `.`、`.lock` 后缀）统一走 SHA-256 截断哈希（`dept-u-<12hex>`），
 * 杜绝 `slug()` 折叠碰撞、`pruneStaleWorktreeArtifacts` 误伤或 `git worktree add -b` 因非法分支名失败。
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

/** 判断一条 worktree 记录是否为部门主分支工作树。 */
export function isDepartmentWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "department";
}

/** 任务 worktree 放在对应团队的 Steward 状态目录。 */
export function worktreePath(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(stewardRoot(root, teamName), "worktrees", slug(taskId));
}

/** 隔离临时分支的团队前缀（默认团队 `steward/`，命名团队 `steward-team/<team>/`）。 */
export function worktreeBranchPrefix(teamName: string = DEFAULT_TEAM): string {
	const resolved = normalizeTeamName(teamName);
	return resolved === DEFAULT_TEAM ? "steward/" : `steward-team/${slug(resolved)}/`;
}

/**
 * 分支是否属于本团队的隔离临时分支。兜底扫盘、清理与孤儿分支回收共用这一处判断，避免规则在几处漂移：
 * 旧实现只认 `steward/`，命名团队的分支被记成空串、清理时也删不掉，同一 taskId 重建就撞
 * `branch already exists`。
 *
 * 不传 teamName 时按缺省团队（`steward/`）判断，不猜「任意团队」：拿不到团队上下文的调用方
 * 删不动别的团队的分支是可以接受的（保留现场），反过来把 `steward-team/<任意团队>/` 都认成
 * 自己的临时分支，就会在没有归属证据时误删他队的待合并提交。
 */
export function isWorktreeBranch(branch: string, teamName: string = DEFAULT_TEAM): boolean {
	return branch.startsWith(worktreeBranchPrefix(teamName));
}

/** 隔离期的临时分支名（默认团队沿用 `steward/<taskId>`，命名团队使用 `steward-team/<team>/<taskId>` 防冲突）。 */
export function worktreeBranch(taskId: string, teamName: string = DEFAULT_TEAM): string {
	return `${worktreeBranchPrefix(teamName)}${slug(taskId)}`;
}

/** 对应团队的 worktree 锁文件；checkout 与索引均清理后可由上层安全回收。 */
export function worktreeLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(stewardPaths(root, teamName).locks, `worktree-${slug(taskId)}.sqlite`);
}

/** 对应工作树的短生命周期 Git 写入互斥锁（序列化跨进程并发 merge / sync，不与常驻成员的生命周期 shared 锁冲突）。 */
export function worktreeGitLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(stewardPaths(root, teamName).locks, `worktree-git-${slug(taskId)}.sqlite`);
}

const LOCK_SIDECAR_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;

/**
 * 经由固定常驻的 `worktree-locks.sqlite` 序列获取单任务 `worktree-*.sqlite` 锁：
 * 保证打开/加锁与 `removeHeldLockFile` 的 unlink+close 严格互斥，消除 POSIX 双 inode 竞态。
 */
export function acquireWorktreeLock(lockPath: string, mode: "shared" | "exclusive" = "exclusive"): () => void {
	return withWorktreeLockRegistry(lockPath, () => acquireProjectLock(lockPath, mode, 0));
}

/**
 * 在固定常驻的 `worktree-locks.sqlite` 序列化保护下，清理已独占持有的无主 `worktree-*.sqlite`（及伴生文件）并关闭句柄：
 * 其他进程打开该路径前必先获 `worktree-locks.sqlite`，因此在 unlink + release 完成前不可能有新进程打开新 inode。
 */
export function removeHeldLockFile(lockPath: string, release: () => void): boolean {
	const tryUnlinkAll = (): boolean => {
		for (const suffix of LOCK_SIDECAR_SUFFIXES) {
			rmSync(`${lockPath}${suffix}`, { force: true });
		}
		return !existsSync(lockPath);
	};
	const unlinkAndClose = (): boolean => {
		let unlinked = false;
		try {
			unlinked = tryUnlinkAll();
		} catch {
			unlinked = false;
		}
		try {
			release();
		} catch {
			// 忽略句柄关闭异常。
		}
		if (!unlinked && existsSync(lockPath)) {
			try {
				return tryUnlinkAll();
			} catch {
				return false;
			}
		}
		return unlinked;
	};
	try {
		return withWorktreeLockRegistry(lockPath, unlinkAndClose);
	} catch {
		// 注册表锁异常时只释放旧句柄、绝不裸删锁文件，避免破坏 POSIX 不变量。
		try {
			release();
		} catch {
			// 忽略句柄关闭异常。
		}
		return false;
	}
}

function hasCheckoutOrIndexForSlug(root: string, slugName: string, teamName: string = DEFAULT_TEAM): boolean {
	for (const state of teamStateDirs(root, teamName)) {
		if (existsSync(join(state, "worktrees", slugName))) return true;
		if (existsSync(join(state, "worktree-index", `${slugName}.json`))) return true;
	}
	return false;
}

function canonicalDir(dir: string): string {
	const abs = resolve(dir);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

type RootSnapshot = {
	/** 仓库 toplevel 的 canonical 路径；非 Git 仓库时 undefined。 */
	root?: string;
	/** cwd canonical 路径，以及与之不同的仓库 toplevel（存在时）。 */
	roots: string[];
};

/**
 * 一次解析出 cwd 与仓库根：`repoRoot` 是子进程，同一次查询链里只应跑一次。
 * 不做跨调用缓存：cwd 随时可能被移动或重建，跨调用记忆会读到过期根。
 */
function rootSnapshot(dir: string): RootSnapshot {
	const anchor = canonicalDir(dir);
	const repo = repoRoot(anchor);
	const canonRepo = repo ? canonicalDir(repo) : undefined;
	return { root: canonRepo, roots: canonRepo && canonRepo !== anchor ? [anchor, canonRepo] : [anchor] };
}

function candidateRoots(dir: string): string[] {
	return rootSnapshot(dir).roots;
}

function candidateStateDirs(dir: string, teamName: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const r of candidateRoots(dir)) {
		for (const state of teamStateDirs(r, teamName)) {
			if (!seen.has(state)) {
				seen.add(state);
				out.push(state);
			}
		}
	}
	return out;
}

/**
 * 安全清理无对应 worktree/索引/在途任务、且未加锁的历史 `worktree-*.sqlite` 文件；
 * 绝不触碰 `state.sqlite`、`task-history.sqlite` 或 `session-*.sqlite`。
 */
export function pruneStaleWorktreeLocks(
	dir: string,
	options: { activeTaskIds?: ReadonlySet<string>; teamName?: string } = {},
): string[] {
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const roots = candidateRoots(dir);
	const states = candidateStateDirs(dir, teamName);

	const liveSlugs = new Set<string>();
	for (const rec of loadWorktrees(dir, teamName)) liveSlugs.add(slug(rec.taskId));
	if (options.activeTaskIds) {
		for (const taskId of options.activeTaskIds) liveSlugs.add(slug(taskId));
	}
	for (const state of states) {
		for (const sub of ["worktrees", "worktree-index"]) {
			const subDir = join(state, sub);
			if (!existsSync(subDir)) continue;
			for (const entry of readdirSync(subDir)) {
				const stem = sub === "worktree-index" && entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				if (stem) liveSlugs.add(stem);
			}
		}
	}

	const removed: string[] = [];
	const seenLockDirs = new Set<string>();
	for (const r of roots) {
		const locksDir = stewardPaths(r, teamName).locks;
		if (seenLockDirs.has(locksDir) || !existsSync(locksDir)) continue;
		seenLockDirs.add(locksDir);
		for (const entry of readdirSync(locksDir).sort((a, b) => a.localeCompare(b))) {
			const match = /^worktree-(?:git-)?(.+)\.sqlite$/.exec(entry);
			if (!match?.[1]) continue;
			const lockSlug = match[1];
			if (liveSlugs.has(lockSlug)) continue;
			const lockPath = join(locksDir, entry);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				if (roots.some((cand) => hasCheckoutOrIndexForSlug(cand, lockSlug, teamName))) {
					release();
					release = undefined;
					continue;
				}
				if (removeHeldLockFile(lockPath, release)) {
					removed.push(entry);
				}
				release = undefined;
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) {
					// 单个锁清理异常不影响其他锁与主清理流程。
				}
			} finally {
				release?.();
			}
		}
	}
	return removed;
}

/**
 * 部门主分支的 taskId 一律由 `departmentWorktreeId` 生成、以 `dept-` 开头（普通任务恒为 `t-<时间戳>-<哈希>`）。
 * 索引丢失后这是唯一还能确定的身份线索：没有它，部门树会被当成普通任务树，驻留、嵌套目标与下级保护一并失效。
 */
function looksLikeDepartmentId(taskId: string): boolean {
	return taskId.startsWith("dept-");
}

function recordFile(path: string): string {
	return join(dirname(dirname(path)), "worktree-index", `${basename(path)}.json`);
}

/** 从落盘索引恢复验收入口，兼容没有基线记录的旧 Git worktree。 */
export function loadWorktrees(dir: string, teamName: string = DEFAULT_TEAM): WorktreeRecord[] {
	const snapshot = rootSnapshot(dir);
	const root = snapshot.root;
	if (!root) return [];
	const records = new Map<string, WorktreeRecord>();
	const states: string[] = [];
	const stateRoots = new Map<string, string>();
	for (const r of snapshot.roots) {
		for (const state of teamStateDirs(r, teamName)) {
			if (stateRoots.has(state)) continue;
			stateRoots.set(state, r);
			states.push(state);
		}
	}
	const stateRootOf = (stateDir: string): string => stateRoots.get(stateDir) ?? root;
	for (const state of states) {
		const index = join(state, "worktree-index");
		if (!existsSync(index)) continue;
		const stateRoot = stateRootOf(state);
		for (const file of readdirSync(index)) {
			try {
				const stored = JSON.parse(readFileSync(join(index, file), "utf8"));
				const { taskId, base, baseCommit, createdAt, owner, department, assigner, branch, kind, parentPath, parentTaskId } = stored;
				if (typeof taskId !== "string" || `${slug(taskId)}.json` !== file || typeof base !== "string" ||
					typeof baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) || typeof createdAt !== "number") continue;
				const path = canonicalDir(join(state, "worktrees", slug(taskId)));
				records.set(path, {
					taskId,
					root,
					stateRoot: typeof stored.stateRoot === "string" && stored.stateRoot ? stored.stateRoot : stateRoot,
					path,
					branch: typeof branch === "string" && branch ? branch : worktreeBranch(taskId, teamName),
					base,
					baseCommit,
					createdAt,
					...(typeof owner === "string" ? { owner } : {}),
					...(typeof department === "string" ? { department } : {}),
					...(typeof assigner === "string" ? { assigner } : {}),
					...(kind === "task" || kind === "department" ? { kind } : {}),
					...(typeof parentPath === "string" && parentPath ? { parentPath: canonicalDir(parentPath) } : {}),
					...(typeof parentTaskId === "string" && parentTaskId ? { parentTaskId } : {}),
				});
			} catch {
				// 旧 checkout 或索引损坏时仍可用 Git 的路径与分支找回现场，不猜合并目标。
			}
		}
	}
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	for (const entry of listed.stdout.split("\0\0")) {
		const parts = entry.split("\0");
		const location = parts[0];
		if (!location?.startsWith("worktree ")) continue;
		const path = location.slice("worktree ".length);
		const matchedState = states.find((state) => dirname(path) === join(state, "worktrees"));
		if (records.has(path) || !matchedState) continue;
		const taskId = basename(path);
		const branchLine = parts.find((line) => line.startsWith("branch refs/heads/"));
		const actualBranch = branchLine ? branchLine.slice("branch refs/heads/".length) : "";
		records.set(path, {
			taskId,
			root,
			stateRoot: stateRootOf(matchedState),
			path,
			branch: actualBranch,
			base: "",
			createdAt: 0,
			...(looksLikeDepartmentId(taskId) ? { kind: "department" as const } : {}),
		});
	}
	// 兜底扫盘：捕获未登记在 git worktree 或索引损坏遗留的孤儿目录，避免 /steward clear 永久卡死且无法处理。
	for (const state of states) {
		const worktreesDir = join(state, "worktrees");
		if (!existsSync(worktreesDir)) continue;
		const stateRoot = stateRootOf(state);
		for (const entry of readdirSync(worktreesDir)) {
			// `.claim` 及其夺权残骸（`.claim.stale.<pid>` / `.claim.pruned.<pid>`）是建树期间的临时件，不是目录也不是记录：
			// 当孤儿目录收录会变成 taskId `t-x.claim` 的幽灵记录。
			if (isClaimArtifactName(entry)) continue;
			const path = join(worktreesDir, entry);
			if (records.has(path)) continue;
			const detected = currentBranch(path);
			const branch = detected && isWorktreeBranch(detected, teamName) ? detected : "";
			records.set(path, {
				taskId: entry,
				root,
				stateRoot,
				path,
				branch,
				base: "",
				createdAt: 0,
				...(looksLikeDepartmentId(entry) ? { kind: "department" as const } : {}),
			});
		}
	}
	return [...records.values()];
}

/**
 * 回滚 `git worktree add -b` 的半成品。
 *
 * hook（如 post-checkout）或磁盘在 checkout 阶段失败时，目录、`.git/worktrees` 登记甚至分支都已落地，
 * git 的退出码却是失败；不清理就会让同一 taskId 的重试永远撞 `branch already exists`，该任务再也无法隔离。
 * 分支只在仍停在本次起点（等于没有产出）时才删，绝不丢别人的提交。
 */
function rollbackFailedWorktreeAdd(root: string, branch: string, path: string, start: string): void {
	if (existsSync(path)) {
		git(root, ["worktree", "remove", "--force", path]);
		// remove 被 hook/权限挡住时目录还在；这里只删本次刚建出来的路径。
		if (existsSync(path)) rmSync(path, { recursive: true, force: true });
	} else {
		// 目录没落地但登记可能已写：按路径移除登记，避免残留挡住下一次 add。
		git(root, ["worktree", "remove", "--force", path]);
	}
	const tip = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
	if (tip.ok && tip.stdout === start) git(root, ["branch", "-D", branch]);
}

/** 占位文件内容暂不可解析（持有者刚 open 还没写）时的宽限：这段窗口内一律视为存活，绝不删。 */
const CLAIM_PARSE_GRACE_MS = 5_000;

/**
 * 占位的最大存活时间。占位只在 `git worktree add` 期间存在（秒级），超过这个时限的残骸必然是崩溃遗留：
 * 光靠 `kill(pid, 0)` 会被 PID 复用骗过去，那个 taskId 就永远建不出树了。
 */
const CLAIM_MAX_AGE_MS = 10 * 60_000;

/**
 * 占位文件互斥：同 taskId 的并发建树只允许一个进程走到 `git worktree add`。
 * `wx` 创建是原子的，输方当场出局；占位里写持有者指纹 `pid:starttimeTicks`，读端比 ticks 判 PID 复用。
 * 判活要留宽限：`open(wx)` 与写入 pid 之间有一瞬是空文件，此刻读到的「不可解析」不能当成陈旧。
 */
function claimWorktree(path: string): boolean {
	const claim = `${path}.claim`;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			writeFileSync(claim, claimFingerprint(), { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
			const judged = claimIdentity(claim);
			const verdict = claimVerdict(claim);
			if (verdict === "live") return false;
			// 占位名被建成目录（EISDIR）：我们只写文件，这永远是残骸，直接挡着会让那个 taskId 永久建不出树。
			// 只在 lstat 确认是目录时才递归删掉再重抢；删不动就跳过本轮（EACCES 的文件读不出，走不到这里）。
			if (verdict === "stale" && claimIsDirectory(claim)) {
				try {
					rmSync(claim, { recursive: true, force: true });
				} catch {
					continue;
				}
				continue;
			}
			// 判陈旧与回收之间不能直接 `rmSync` + `wx`：两个进程会互删对方刚建的新占位，双双拿到 claim。
			// 回收必须原子夺权——rename 到以自己 pid 命名的独占名，只有 rename 成功者才有权删残骸并重抢。
			const seized = `${claim}.stale.${process.pid}.${attempt}`;
			// 单测用它把「判完到动手」的窗口撑开，好让这段竞态可复现（见 worktree.mjs 的延迟用例）。
			const delayMs = Number(process.env.PI_STEWARD_TEST_CLAIM_DELAY_MS ?? 0);
			if (delayMs > 0) {
				// 测试握手：写「已判陈旧、尚未夺权」信号，然后等父进程确认文件才继续夺权。
				// 只发信号再睡固定时长的话，父进程被暂停/负载卡住时会错过窗口，用例就会误判。
				// 无确认文件环境变量时退回原来的「只撑开固定窗口」行为（生产路径完全不受影响）。
				pauseAtTestGate(
					"PI_STEWARD_TEST_CLAIM_SIGNAL_FILE",
					"PI_STEWARD_TEST_CLAIM_ACK_FILE",
					delayMs,
				);
			}
			try {
				renameSync(claim, seized);
			} catch {
				// 别人先夺走了：回环重判，下一轮多半撞上对方的新占位而认输。
				continue;
			}
			// rename 只保证搬走的是「此刻叫这个名字的文件」：判完到 rename 之间原持有者可能已释放、
			// 别人立刻用 `wx` 建了新占位。搬走的若不是判完时那一份（内容/inode 变了），必须原样还回去，
			// 否则会把别人的活占位删掉，两个进程同时走进 `git worktree add`。
			if (!sameClaim(seized, judged)) {
				// 单测把「rename 完」到「动手还回」的窗口撑开，让第三方有机会重新占位（见 worktree.mjs）。
				const restoreDelayMs = Number(process.env.PI_STEWARD_TEST_CLAIM_RESTORE_DELAY_MS ?? 0);
				if (restoreDelayMs > 0) {
					// 第二段窗口同样走握手：先报「已搬走、尚未还回」，等父进程摆好第三方占位再继续。
					pauseAtTestGate(
						"PI_STEWARD_TEST_CLAIM_RESTORE_SIGNAL_FILE",
						"PI_STEWARD_TEST_CLAIM_RESTORE_ACK_FILE",
						restoreDelayMs,
					);
				}
				// 还回用硬链接：目标已存在是 EEXIST（原子失败），不像 rename 会把第三方刚建的活占位覆盖掉。
				// EEXIST 即放弃——不动第三方的占位，自己搬出来的 seized 留给 prune 按指纹回收。
				try {
					linkSync(seized, claim);
					rmSync(seized, { force: true });
				} catch {
					// 覆盖风险为零的代价是可能留下一个 seized 残骸，交给 prune 收。
				}
				return false;
			}
			rmSync(seized, { force: true });
		}
	}
	return false;
}

/** 判陈旧时看到的那份占位：持有者 pid 与 inode，用来确认夺走的仍是判过的那一份。 */
function claimIdentity(claim: string): { raw: string; ino: number } | null {
	try {
		return { raw: readFileSync(claim, "utf8").trim(), ino: statSync(claim).ino };
	} catch {
		return null;
	}
}

function sameClaim(candidate: string, judged: { raw: string; ino: number } | null): boolean {
	if (!judged) return false;
	const now = claimIdentity(candidate);
	return now !== null && now.raw === judged.raw && now.ino === judged.ino;
}

/** 写进占位的持有者指纹：`pid:starttimeTicks`。读端直接比同一把 ticks，不需要知道 HZ；`/proc` 不可用（win32）退回纯 pid。 */
function claimFingerprint(): string {
	const ticks = procStartTicks(process.pid);
	return ticks === null ? String(process.pid) : `${process.pid}:${ticks}`;
}

/** `/proc/<pid>/stat` 第 22 个字段：进程启动时刻的时钟滴答（不换算成时间，直接可比）。读不到返回 null。 */
function procStartTicks(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		return Number.isFinite(ticks) ? ticks : null;
	} catch {
		return null;
	}
}

/** 只在 lstat 确认这个路径是目录（占位名被建成目录的残骸）时才允许递归删。 */
function claimIsDirectory(claim: string): boolean {
	try {
		return lstatSync(claim).isDirectory();
	} catch {
		return false;
	}
}

function claimVerdict(claim: string): "live" | "stale" | "gone" {
	let raw: string;
	let mtimeMs: number;
	try {
		raw = readFileSync(claim, "utf8").trim();
		mtimeMs = statSync(claim).mtimeMs;
	} catch (error) {
		const code = (error as { code?: string }).code;
		// 正被持有者回收：不删不猜，直接再抢一次。
		if (code === "ENOENT") return "gone";
		// 占位名被建成目录（EISDIR）：我们只写文件，这永远是残骸，判陈旧交给上层递归删掉再重抢。
		// 读权限都没有的（EACCES）维持抛出，由上层跳过。
		if (code === "EISDIR") return "stale";
		throw error;
	}
	const ageMs = Date.now() - mtimeMs;
	const owner = Number.parseInt(raw, 10);
	// 先问 pid 死活：活着的持有者即便占位超龄（会话跑十几小时很常见）也一个都不许动。
	if (Number.isFinite(owner) && owner > 0) {
		if (!processAlive(owner)) return "stale";
		// 新格式带 `starttimeTicks` 指纹：直接比 ticks——对不上就是这个 pid 已被复用给另一个进程，
		// 与超龄无关，判陈旧；`/proc` 读不到（非 Linux、跨命名空间）时比不了指纹，退回超龄闸门。
		const ticks = Number(raw.slice(raw.indexOf(":") + 1));
		if (raw.includes(":") && Number.isFinite(ticks)) {
			const now = procStartTicks(owner);
			if (now === null) return ageMs > CLAIM_MAX_AGE_MS ? "stale" : "live";
			return now === ticks ? "live" : "stale";
		}
		// 旧格式只有 pid：没有指纹可比，超龄时再用 /proc 启动时刻复核（PID 复用兜底）。
		if (ageMs > CLAIM_MAX_AGE_MS) return pidStartedAfter(owner, mtimeMs) ? "stale" : "live";
		return "live";
	}
	return ageMs > CLAIM_PARSE_GRACE_MS ? "stale" : "live";
}

/** 超龄占位的 pid 是不是「占位写下之后才启动」的无关进程（PID 复用）。读不到 /proc 时保守认活。 */
function pidStartedAfter(pid: number, claimMtimeMs: number): boolean {
	try {
		// cmdline 为空 = 僵尸/已终止：没有真持有者，不必再看启动时间。
		if (readFileSync(`/proc/${pid}/cmdline`, "utf8").trim() === "") return true;
	} catch {
		return false;
	}
	const ticks = procStartTicks(pid);
	if (ticks === null) return false;
	const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	if (!Number.isFinite(uptimeSec)) return false;
	// 留 1s 余量：占位写入与进程启动的先后本就在同一秒内抖动。
	return Date.now() - (uptimeSec - ticks / 100) * 1000 > claimMtimeMs + 1_000;
}

/** 只删自己写进去的占位：finally 里绝不能清掉别人刚抢到的 claim。 */
function releaseClaim(path: string): void {
	const claim = `${path}.claim`;
	try {
		const raw = readFileSync(claim, "utf8").trim();
		// 新指纹（`pid:starttimeTicks`）与旧格式（纯 pid）都要认得是自己写的。
		if (raw === String(process.pid) || raw.startsWith(`${process.pid}:`)) rmSync(claim, { force: true });
	} catch {
		// 已被回收或已换手：无需清理。
	}
}

/** 失败信息像不像「和另一个 git 进程抢同一份仓库」：ref 锁、index 锁、分支名撞车。 */
const CONTENDED_FAILURE = /cannot lock ref|already exists|index\.lock|error: couldn't|unable to create '.*\.lock'/i;

/**
 * 逐败者视角核实「这份现场是不是别人的」。
 *
 * 撞锁失败时赢家可能刚建好分支、登记随后才落盘：先等一小会儿再判，避免在窗口里把赢家删掉；
 * 而 hook/磁盘这类自家 checkout 阶段的失败不在此列 —— 那登记的是我们自己的半成品，必须回滚。
 */
function foreignCheckout(root: string, path: string, failure: string): boolean {
	if (!CONTENDED_FAILURE.test(failure)) return false;
	if (existsSync(recordFile(path))) return true;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		if (attempt > 0) sleepSync(50);
		const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
		if (listed.ok && listed.stdout.split("\0").includes(`worktree ${path}`)) return true;
	}
	return false;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 单测专用「暂停点」：把「判完/搬完」到「下一步动手」的窗口撑开，直到测试进程确认文件落地为止。
 *
 * 之前这里只 `sleepSync(delayMs)`，父进程必须在固定预算内把占位改完——父进程被暂停或负载卡住
 * 超过预算时窗口就已关闭，测试会以「认输/成功」的产物误判，而不是明确超时。
 * 现在改成双向握手：先写 signalFile 表示「我已停在窗口里」，再等 ackFile 出现才继续；
 * 两侧各有明确上界（delayMs 是硬上限，不会无限等）。生产未设这两个环境变量时行为不变。
 */
function pauseAtTestGate(signalFileEnv: string, ackFileEnv: string, delayMs: number): void {
	const signalFile = process.env[signalFileEnv];
	const ackFile = process.env[ackFileEnv];
	const deadline = Date.now() + delayMs;
	const signal = () => {
		if (!signalFile) return;
		try {
			writeFileSync(signalFile, claimFingerprint());
		} catch {
			// 纯测试信号：写不进去不影响建树本身。
		}
	};
	if (!ackFile) {
		// 没有握手对端：维持旧行为（只撑开固定窗口）。
		signal();
		sleepSync(delayMs);
		return;
	}
	signal();
	while (!existsSync(ackFile) && Date.now() < deadline) sleepSync(20);
	if (!existsSync(ackFile)) throw new Error(`test handshake did not confirm within ${delayMs}ms: ${ackFile}`);
	try {
		unlinkSync(ackFile);
	} catch {
		// 确认文件已被对端清理也可以继续。
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === "EPERM";
	}
}

function createSafeSymlink(target: string, linkPath: string): boolean {
	try {
		if (process.platform === "win32") {
			const isDir = statSync(target).isDirectory();
			symlinkSync(target, linkPath, isDir ? "junction" : "file");
		} else {
			symlinkSync(target, linkPath);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * 为隔离 worktree 映射 `node_modules` 共享软链视图：创建真实的 `worktree/node_modules/`（以及
 * 真实的 `.bin/` 与 `@scope/` 目录），仅将各依赖包与可执行入口按条目软链到主仓 `node_modules`。
 *
 * 注意：该映射并非文件系统级只读挂载，写保护由 `rack/worktree-guard.ts` 承担。
 *
 * 为什么不能整目录 `ln -s <主仓>/node_modules node_modules`：
 * pnpm 12 等包管理器在执行 `pnpm check`/`pnpm unit` 等脚本前会校验 `.pnpm-workspace-state-v1.json`，
 * 发现当前 worktree 路径与主仓不一致后会隐式触发安装，顺着目录软链直接改写主仓 `node_modules`
 * 的软链指向 worktree 内的 `.pnpm`；worktree 删除后主仓即全线断链。
 *
 * 这里刻意跳过 `.pnpm`、`.modules.yaml`、`.pnpm-workspace-state-v1.json` 等全部包管理器内部状态
 * 文件（点开头条目仅保留 `.bin`），并要求 Git 已忽略 `node_modules/`，避免给非 JS 或未忽略仓库
 * 制造脏工作区。
 */
export interface BrokenSymlinkInfo {
	path: string;
	target: string;
}

/**
 * 极速抽检 `node_modules` 中的悬空软链：覆盖顶层（含 `@scope/*`）、`.bin/*` 以及
 * `.pnpm/node_modules/*`（含 `@scope/*`），仅做 `lstat` + `existsSync`，不递归依赖内部文件。
 */
export function findBrokenNodeModulesSymlinks(
	nodeModulesDir: string,
	limit = 5,
	options: { includeTopLevel?: boolean; includeBin?: boolean } = {},
): { total: number; samples: BrokenSymlinkInfo[] } {
	let total = 0;
	const samples: BrokenSymlinkInfo[] = [];
	const inspectDir = (dirPath: string, descendScopes: boolean): void => {
		let entries: string[];
		try {
			entries = readdirSync(dirPath);
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const full = join(dirPath, name);
			let stat;
			try {
				stat = lstatSync(full);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) {
				if (!existsSync(full)) {
					total += 1;
					if (samples.length < limit) {
						let target = "?";
						try {
							target = readlinkSync(full);
						} catch {
							// 忽略无法读取的链接目标。
						}
						samples.push({ path: full, target });
					}
				}
				continue;
			}
			if (descendScopes && name.startsWith("@") && stat.isDirectory()) {
				inspectDir(full, false);
			}
		}
	};
	if (options.includeTopLevel !== false) inspectDir(nodeModulesDir, true);
	if (options.includeBin !== false) inspectDir(join(nodeModulesDir, ".bin"), false);
	inspectDir(join(nodeModulesDir, ".pnpm", "node_modules"), true);
	return { total, samples };
}

/**
 * 判断 `node_modules/` 下的点号条目是否应跳过投影：
 * - 包管理器虚拟存储与元数据（`.pnpm`、`.yarn`、`.npm`、`.bun`、`.modules.yaml` 等）；
 * - 可写构建/工具缓存目录（`.cache`、`.vite`、`.turbo`、`.next`、`.nuxt`、`.parcel-cache` 等）：
 *   绝不能软链回主仓，否则并行 worktree 会互相写坏缓存并污染主仓；让各 worktree 在自身
 *   真实 `node_modules/` 下按需生成隔离缓存即可。
 * - 其余生成客户端目录（如 `.prisma`）保留投影以支持免重新生成直接运行测试。
 */
function isExcludedNodeModulesDotEntry(name: string): boolean {
	if (!name.startsWith(".")) return false;
	return /^(?:\.pnpm(?:-|$|\.)|\.modules\.yaml$|\.package-lock\.json$|\.yarn(?:-|$|\.)|\.npm(?:-|$|\.)|\.bun(?:-|$|\.)|\.DS_Store$|\.ignored_|\.(?:cache|vite|turbo|next|nuxt|parcel-cache|svelte-kit|output|astro|webpack|rspack|rollup\.cache|esbuild|vitest|jest|eslintcache|tsbuildinfo|tmp|temp)(?:$|\.))$/i.test(
		name,
	);
}

/**
 * 解析投影条目目标：
 * - 若条目在主仓已断链，返回 `undefined`（单条跳过，不连累整仓投影）；
 * - 若条目真实路径落入主仓根或主仓源码树（且不在任何 `node_modules` 下），视为 Monorepo `workspace:*` 内部包
 *   （含子包对根包自身的自依赖 `rel === ""`），重映射到当前 worktree 对应路径，避免隔离测试静默读取主仓旧源码；
 * - 其余外部依赖直接指向主仓条目。
 */
function resolveProjectedTarget(srcEntry: string, repoReal: string, checkoutReal: string): string | undefined {
	if (!existsSync(srcEntry)) return undefined;
	try {
		const targetReal = realpathSync(srcEntry);
		const rel = relative(repoReal, targetReal);
		if (rel === "") {
			return checkoutReal;
		}
		if (!rel.startsWith("..") && !isAbsolute(rel)) {
			const segments = rel.split(/[\\/]+/);
			if (!segments.includes("node_modules")) {
				const wtTarget = join(checkoutReal, rel);
				return existsSync(wtTarget) ? wtTarget : undefined;
			}
		}
	} catch {
		// realpath 不可解析时退回原条目（前面已通过 existsSync）。
	}
	return srcEntry;
}

/**
 * 复制 `.bin` shim 到 worktree 时，重映射其中相对指向主仓 `.pnpm` 虚拟存储的路径：
 * worktree `node_modules/` 刻意不投影 `.pnpm` 目录，直接复制 pnpm 生成的 `.cmd`/`.ps1`/sh shim
 * 会导致 `%dp0%\..\.pnpm\...` 或 `$basedir/../.pnpm/...` 指向不存在的 worktree `.pnpm`。
 * 这里将其改写为主仓 `.pnpm` 路径，同时保留指向普通依赖与 workspace 内部包的相对解析。
 */
export function rewriteCopiedBinShim(content: string, srcBinDir: string): string {
	const resolvePnpmTarget = (relPart: string): string => {
		const isWinStyle = relPart.includes("\\") || /^[a-zA-Z]:[\\/]/.test(srcBinDir);
		const normalizedBase = srcBinDir.replace(/\\/g, "/").replace(/\/+$/, "");
		const parts = normalizedBase.split("/");
		const relSegments = relPart.replace(/\\/g, "/").split("/").filter(Boolean);
		for (const seg of relSegments) {
			if (seg === "..") {
				if (parts.length > 1) parts.pop();
			} else if (seg !== ".") {
				parts.push(seg);
			}
		}
		const joined = parts.join("/");
		return isWinStyle ? joined.replace(/\//g, "\\") : joined;
	};
	return content
		.replace(
			/(?:%dp0%|%~dp0)([\\/]?(?:\.\.[\\/])+(?:node_modules[\\/])?\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		)
		.replace(
			/\$(?:\{)?basedir(?:\})?((?:[\\/]\.\.)+(?:[\\/]node_modules)?[\\/]\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		);
}

function copyBinShim(srcBin: string, resolved: string, dstBin: string): boolean {
	try {
		const st = statSync(resolved);
		if (!st.isFile()) return false;
		if (st.size <= 128 * 1024) {
			const buf = readFileSync(resolved);
			if (!buf.includes(0)) {
				const rewritten = rewriteCopiedBinShim(buf.toString("utf8"), dirname(srcBin));
				writeFileSync(dstBin, rewritten, { encoding: "utf8", mode: st.mode });
				return true;
			}
		}
		copyFileSync(resolved, dstBin);
		return true;
	} catch {
		return false;
	}
}

/** 投影 `.bin` 条目：Windows `.cmd`/`.ps1` shim 优先复制并重映射 `.pnpm` 路径，其余走软链并支持 workspace 重定向。 */
function projectBinEntry(srcBin: string, dstBin: string, binName: string, repoReal: string, checkoutReal: string): boolean {
	const resolved = resolveProjectedTarget(srcBin, repoReal, checkoutReal);
	if (!resolved) return false;
	if (process.platform === "win32" && /\.(?:cmd|ps1|bat)$/i.test(binName)) {
		if (copyBinShim(srcBin, resolved, dstBin)) return true;
	}
	if (createSafeSymlink(resolved, dstBin)) return true;
	// Windows 非开发者模式无法创建文件软链时，对小可执行 shim 退回复制（并重映射 .pnpm 路径）。
	if (process.platform === "win32") {
		return copyBinShim(srcBin, resolved, dstBin);
	}
	return false;
}

function projectSingleNodeModulesDir(
	srcNm: string,
	dstNm: string,
	repoReal: string,
	checkoutReal: string,
	checkoutPath: string,
	gitIgnorePath: string,
): boolean {
	try {
		if (!statSync(srcNm).isDirectory()) return false;
	} catch {
		return false;
	}
	// 主仓 `.pnpm/node_modules` 存在悬空软链时拒绝静默投影破损依赖树；
	// 顶层与 `.bin` 里的孤立断链由下方逐条跳过，不再一断全弃。
	if (findBrokenNodeModulesSymlinks(srcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0) return false;
	try {
		lstatSync(dstNm);
		// 目标已存在（真实目录或已有软链）：原样保留，绝不覆写。
		return false;
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") return false;
	}
	// 必须带尾斜杠：目录尚未落盘时，`node_modules/` 同时匹配 `.gitignore` 中的 `node_modules/` 与 `node_modules`。
	if (!git(checkoutPath, ["check-ignore", "-q", gitIgnorePath]).ok) return false;

	let created = false;
	let linked = 0;
	try {
		const entries = readdirSync(srcNm, { withFileTypes: true });
		mkdirSync(dstNm, { recursive: true });
		created = true;
		for (const entry of entries) {
			const name = entry.name;
			const srcEntry = join(srcNm, name);
			if (name === ".bin") {
				try {
					if (!statSync(srcEntry).isDirectory()) continue;
				} catch {
					continue;
				}
				const dstBin = join(dstNm, ".bin");
				mkdirSync(dstBin, { recursive: true });
				for (const binName of readdirSync(srcEntry)) {
					const srcBin = join(srcEntry, binName);
					if (projectBinEntry(srcBin, join(dstBin, binName), binName, repoReal, checkoutReal)) linked++;
				}
				continue;
			}
			if (name.startsWith(".")) {
				// 跳过包管理器元数据、虚拟存储与可写构建缓存（.vite/.cache/.turbo/.next/.nuxt 等）；
				// 其余生成客户端目录（如 `.prisma`）按需投影。
				if (isExcludedNodeModulesDotEntry(name)) continue;
				let isDotDir = false;
				try {
					isDotDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (!isDotDir) continue;
				const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
				if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
				continue;
			}
			// `@scope` 建为真实目录后逐包软链，防止针对作用域内条目的写入穿透到主仓，同时支持 workspace 内部包重定向。
			if (name.startsWith("@")) {
				let isScopeDir = false;
				try {
					isScopeDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (isScopeDir) {
					const dstScope = join(dstNm, name);
					mkdirSync(dstScope, { recursive: true });
					let scopeLinked = 0;
					for (const subName of readdirSync(srcEntry)) {
						if (subName.startsWith(".")) continue;
						const srcSub = join(srcEntry, subName);
						const target = resolveProjectedTarget(srcSub, repoReal, checkoutReal);
						if (target && createSafeSymlink(target, join(dstScope, subName))) {
							linked++;
							scopeLinked++;
						}
					}
					if (scopeLinked === 0) {
						try {
							rmSync(dstScope, { recursive: true, force: true });
						} catch {
							// 清理空 scope 目录失败不影响主流程。
						}
					}
					continue;
				}
			}
			const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
			if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
		}
		if (linked === 0) {
			rmSync(dstNm, { recursive: true, force: true });
			return false;
		}
		return true;
	} catch {
		if (created) {
			try {
				rmSync(dstNm, { recursive: true, force: true });
			} catch {
				// 清理失败也不阻断 worktree 创建。
			}
		}
		return false;
	}
}

const WORKSPACE_SCAN_SKIP = new Set([
	"node_modules",
	".git",
	".pi",
	".steward",
	"dist",
	"build",
	"out",
	"coverage",
	"tmp",
	"temp",
]);

/** 发现 Monorepo 中自带 `node_modules` 的子包相对目录（支持最多 4 层嵌套如 `packages/scope/pkg`，上限 64 个）。 */
function discoverWorkspaceNodeModulesRelDirs(repo: string): string[] {
	const found: string[] = [];
	const walk = (relDir: string, depth: number): void => {
		if (found.length >= 64 || depth > 4) return;
		const abs = relDir ? join(repo, relDir) : repo;
		let entries;
		try {
			entries = readdirSync(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (found.length >= 64) return;
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			if (entry.name.startsWith(".") || WORKSPACE_SCAN_SKIP.has(entry.name)) continue;
			const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
			const childAbs = join(repo, childRel);
			if (existsSync(join(childAbs, "package.json")) && existsSync(join(childAbs, "node_modules"))) {
				found.push(childRel);
				continue;
			}
			if (depth < 4) walk(childRel, depth + 1);
		}
	};
	walk("", 1);
	return found;
}

export function projectWorktreeNodeModules(repo: string, checkoutPath: string): boolean {
	// 根仓 `.pnpm/node_modules` 存在悬空软链时，连同全部 workspace 子包一并中止投影，
	// 避免根仓失败后仍把指向破损根 `.pnpm` 的子包投影进 worktree。
	const rootSrcNm = join(repo, "node_modules");
	if (
		existsSync(rootSrcNm) &&
		findBrokenNodeModulesSymlinks(rootSrcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0
	) {
		return false;
	}
	let repoReal: string;
	let checkoutReal: string;
	try {
		repoReal = realpathSync(repo);
		checkoutReal = realpathSync(checkoutPath);
	} catch {
		repoReal = resolve(repo);
		checkoutReal = resolve(checkoutPath);
	}
	let projected = projectSingleNodeModulesDir(
		rootSrcNm,
		join(checkoutPath, "node_modules"),
		repoReal,
		checkoutReal,
		checkoutPath,
		"node_modules/",
	);
	for (const relPkg of discoverWorkspaceNodeModulesRelDirs(repo)) {
		const wtPkgDir = join(checkoutPath, relPkg);
		if (!existsSync(wtPkgDir)) continue;
		const subProjected = projectSingleNodeModulesDir(
			join(repo, relPkg, "node_modules"),
			join(wtPkgDir, "node_modules"),
			repoReal,
			checkoutReal,
			checkoutPath,
			`${relPkg}/node_modules/`,
		);
		if (subProjected) projected = true;
	}
	return projected;
}

/** 建一份隔离 checkout，记录实际起点。已有目录/登记时直接拒绝；add 失败时回滚半成品。 */
export function createWorktree(input: {
	root: string;
	taskId: string;
	/** 所属团队名（默认 `"default"`，用于隔离 worktree 目录与分支命名）。 */
	teamName?: string;
	/** 并行派活时允许基线目录保留已有改动，隔离 checkout 从基线 HEAD 建立。 */
	allowDirty?: boolean;
	owner?: string;
	department?: string;
	assigner?: string;
	/** 工作树类型（`"department"` 表示部门主分支工作树，默认 `"task"`）。 */
	kind?: "task" | "department";
	/** 可选基线工作树目录（如父部门工作树）：从该目录当前分支与 HEAD 切出，并记为 `parentPath`。 */
	baseDir?: string;
	/** 可选父工作树标识（如父部门主分支 `dept-*`）。 */
	parentTaskId?: string;
}): WorktreeRecord {
	const teamName = input.teamName ?? DEFAULT_TEAM;
	// 统一经 realpathSync 规范化（兼容 macOS `/var` -> `/private/var` 等软链目录），
	// 避免 `repoRoot(record.path) !== record.path` 导致 merge/remove/inspect 报错或重复登记。
	const anchor = canonicalDir(input.root);
	const repo = repoRoot(anchor) ?? anchor;
	const baseTarget = input.baseDir ? canonicalDir(input.baseDir) : repo;
	if (!existsSync(baseTarget)) {
		throw new WorktreeError(`baseline worktree directory does not exist: ${baseTarget}`, `基线工作树目录不存在：${baseTarget}`);
	}
	const isNestedBase = canonicalDir(baseTarget) !== canonicalDir(repo);
	const path = worktreePath(anchor, input.taskId, teamName);
	const branch = worktreeBranch(input.taskId, teamName);
	// `git worktree add` 要 checkout 整份仓库，慢起来没上限：这些 git 子进程（含建目录）全放在 lock 外。
	// 持有 state 锁期间跑 git，另一个前台会话的结单会在 acquireProjectLock(timeout:0) 上立刻抛
	// ProjectBusyError，用户看到的就是「无法写入任务账本…请稍后重试」且窗口无上限。
	// 锁内只保留占用复核与登记落盘，两者都是微秒级的本地读写。
	const base = currentBranch(baseTarget);
	if (!base) {
		throw new WorktreeError(
			"detached HEAD: no branch to use as a baseline, cannot isolate",
			"detached HEAD：没有分支可作基线，无法隔离",
		);
	}
	if (!input.allowDirty && isDirty(baseTarget)) {
		const where = isNestedBase ? "the parent department worktree" : "the main directory";
		const whereZh = isNestedBase ? "上级部门工作树" : "主目录";
		throw new WorktreeError(
			`${where} has uncommitted changes: commit or stash them before assigning parallel work (steward will not stash or overwrite for you)`,
			`${whereZh}有未提交的改动：先提交或收好再并行派活（steward 不会替你 stash 或覆盖）`,
		);
	}
	// 明显的重复先快速失败，省掉一次 checkout；抢占并发仍由锁内二次复核兜底。
	if (existsSync(path) || existsSync(recordFile(path))) {
		throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
	}
	const start = git(baseTarget, ["rev-parse", "--verify", "HEAD"], false).stdout;
	mkdirSync(dirname(path), { recursive: true });
	if (!claimWorktree(path)) {
		throw new WorktreeError(`worktree already awaiting review: ${path} (claim file: ${path}.claim)`, `已有待验收 worktree：${path}（占位文件：${path}.claim）`);
	}
	let added: ReturnType<typeof git>;
	try {
		added = git(repo, ["worktree", "add", "-b", branch, path, start]);
	} finally {
		releaseClaim(path);
	}
	if (!added.ok) {
		const failure = `${added.stderr}${added.stdout}`;
		// 失败信息点名了这个路径：说明目录是别人的现场（git 只在成功时才给我们建目录），不能替它回滚。
		if (failure.includes(path)) throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
		// 撞 ref/index 锁时对方的 checkout 可能已经在落地，败者 stderr 却只提 ref、不含路径：
		// 回滚前必须核实这份现场是不是别人的，否则会把赢家的 checkout 与分支一起删掉。
		if (foreignCheckout(repo, path, failure)) {
			throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
		}
		rollbackFailedWorktreeAdd(repo, branch, path, start);
		throw new WorktreeError(`failed to create worktree: ${failure || path}`, `建 worktree 失败：${failure || path}`);
	}
	const record: WorktreeRecord = {
		taskId: input.taskId,
		root: repo,
		stateRoot: anchor,
		path,
		branch,
		base,
		baseCommit: start,
		createdAt: Date.now(),
		...(input.owner !== undefined ? { owner: input.owner } : {}),
		...(input.department !== undefined ? { department: input.department } : {}),
		...(input.assigner !== undefined ? { assigner: input.assigner } : {}),
		...(input.kind !== undefined ? { kind: input.kind } : {}),
		...(isNestedBase ? { parentPath: baseTarget } : {}),
		...(input.parentTaskId !== undefined ? { parentTaskId: input.parentTaskId } : {}),
	};
	let saved: WorktreeRecord;
	try {
		saved = withStateLock(stewardPaths(anchor, teamName), () => {
			// 锁内二次复核：锁外 checkout 的这段时间里，同一 taskId 的另一次派活可能已经落了登记。
			// 目录不能当判据（它就是本次刚建出来的那个），只复核登记文件。
			if (existsSync(recordFile(path))) {
				throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
			}
			writeJsonAtomic(recordFile(path), record);
			return record;
		});
	} catch (error) {
		// 若写索引失败（如锁忙或磁盘错误）且登记文件未落盘，立即回滚刚建出的 checkout 与分支，
		// 避免残留半成品目录永久污染该 taskId。
		if (!existsSync(recordFile(path))) {
			rollbackFailedWorktreeAdd(repo, branch, path, start);
		}
		throw error;
	}
	projectWorktreeNodeModules(repo, saved.path);
	return saved;
}

/**
 * 审查 diff / 改动清单的起点：取当前基线分支与 HEAD 的 merge-base（等价于 `base...HEAD`）。
 * 部门主分支 `sync` 拉齐上级后，创建时的 `baseCommit..HEAD` 会把上级合进来的改动也算成本工作树的改动；
 * merge-base 只留下本工作树自己的提交（含解冲突结果）。基线分支不存在或算不出时回退 `baseCommit`。
 */
export function reviewBaseOf(record: WorktreeRecord): string | undefined {
	if (record.base && existsSync(record.path)) {
		const ref = `refs/heads/${record.base}`;
		if (git(record.root, ["show-ref", "--verify", "--quiet", ref]).ok) {
			const mergeBase = git(record.path, ["merge-base", ref, "HEAD"]);
			const sha = mergeBase.ok ? mergeBase.stdout.trim() : "";
			if (sha) return sha;
		}
	}
	return record.baseCommit || undefined;
}

/** 隔离 checkout 是否有提交或工作区改动。 */
export function hasChanges(record: WorktreeRecord): boolean {
	const status = git(record.path, ["status", "--porcelain"]);
	if (!status.ok) return false;
	if (status.stdout) return true;
	const head = git(record.path, ["rev-parse", "--verify", "HEAD"]);
	return Boolean(record.baseCommit && head.ok && head.stdout !== record.baseCommit);
}

/**
 * 这条任务该不该走隔离 checkout。
 *
 * 只有 worker 手里的写任务才算：reviewer 只读、manager 没有 write/edit，
 * 给它们开 worktree 只是多一份要清理的目录。
 */
export function shouldIsolateTask(input: {
	role: string | undefined;
	onlyWriteTask: boolean;
	hasWriter: boolean;
}): boolean {
	if (input.role !== "worker") return false;
	if (!input.onlyWriteTask) return false;
	return input.hasWriter;
}

/**
 * 合并回基线：先把隔离里的改动落成一次提交，再在主目录合进来。
 *
 * 冲突时**不 abort**：`git merge` 停下、冲突留在主目录，调用方把现场路径写进回执，
 * 由 boss 决定怎么解。静默 abort 会让「报告说做完了、分支里却有东西」变成常态。
 */
/**
 * 列出被 `.gitignore` 挡住、因而进不了本次合并提交的交付物。
 *
 * 它们是缺陷的另一半：`git add -A -- PROJECT_PATHS` 与 `commit --only` 天然看不见
 * ignored 文件，`status` 也是空的，于是合并成功、worktree 一删，报告/日志/dist 全没了。
 *
 * **只做回执信息，不做合并阻断**：本仓每个 worktree 都挂着 node_modules 这类被忽略
 * 路径，拿 `--ignored` 当守卫会让所有隔离任务卡在验收后清不掉（`removeWorktree` 保持原样）。
 * 只列 `PROJECT_PATHS` 范围内、路径里不含 node_modules、工作区里确实存在的文件。
 *
 * `ok` 必须如实上报：`ls-files` 跑不通时把失败静默成「没有交付物」，就等于替用户
 * 决定「可以放心清理」，这正是要补的缺口。
 */
export function ignoredArtifacts(dir: string): { ok: boolean; files: string[]; more: number } {
	const listed = git(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...PROJECT_PATHS, ...DEPENDENCY_PATHSPECS]);
	if (!listed.ok) return { ok: false, files: [], more: 0 };
	const all = splitNul(listed.stdout)
		.map((path) => path.replace(/\/+$/, "")) // 目录路径的旧规范化：去掉尾斜线再拼 lstat。
		.filter((path) => !path.split("/").includes("node_modules") && listedPathMayExist(join(dir, path)))
		.sort();
	return { ok: true, files: all.slice(0, IGNORED_DELIVERY_LIMIT), more: Math.max(0, all.length - IGNORED_DELIVERY_LIMIT) };
}

/**
 * 有交付物、或压根检测不出交付物时，清理动作必须先停手。
 *
 * 反过来（`ok && files.length === 0`）才是原来那条「合并成功即清理」的路。
 */
export function shouldKeepWorktree(ignored: { ok: boolean; files: readonly string[] }): boolean {
	return !ignored.ok || ignored.files.length > 0;
}

/**
 * 列出主目录（或任意 checkout）里属于项目代码的未提交改动（排除 `.pi/steward*` / `.steward*` 状态目录）。
 * 使用 `-z` 输出避免中文/空格路径被 Git 八进制转义；rename 行跳过旧路径仅取目标路径。
 */
export function dirtyProjectFiles(root: string, limit = 10): { ok: boolean; files: string[]; more: number } {
	const status = git(root, ["status", "--porcelain", "-z", "--", ...PROJECT_PATHS]);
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
		// `-z` 模式下 R/C 记录紧随其后多一条原路径字段，跳过以免把旧路径当成额外文件。
		if (code.includes("R") || code.includes("C")) i += 1;
		if (file) found.push(file);
	}
	return { ok: true, files: found.slice(0, limit), more: Math.max(0, found.length - limit) };
}

/** 检测目录是否停留在未完成的 Git 操作现场（MERGE_HEAD / rebase-merge / rebase-apply / CHERRY_PICK_HEAD / unmerged）。 */
export function pendingGitState(root: string): { kind: PendingState["kind"]; reason: string; conflicting: string[] } | undefined {
	const state = pendingState(root);
	if (!state) return undefined;
	const reason = pendingReason(root, state, false);
	return { kind: state.kind, reason: reason.en, conflicting: state.conflicting };
}

export type WorktreeMergeStrategy = "squash" | "no-ff";

export interface MergeTargetPlan {
	/** 规范化（真实路径）后的合并目标目录 */
	targetDir: string;
	/** 目标是否与登记根目录不同源（嵌套部门主分支） */
	isNested: boolean;
	/** 经策略约束后的实际生效策略 */
	strategy: WorktreeMergeStrategy;
}

/**
 * merge 目标与策略的唯一同源判定：实际合并、boss 工具/运行时预检、CLI 预检都必须走这里，
 * 避免入口各自读 `parentPath` 或裸比较路径而得出不同结论（尤其是旧记录 parentPath 指向根别名）。
 * 目标目录一律先 canonicalDir（消重复分隔符/软链接）再与 canonical root 比较。
 */
export function resolveMergeTarget(
	record: WorktreeRecord,
	options: { targetDir?: string; strategy?: WorktreeMergeStrategy } = {},
): { ok: true; plan: MergeTargetPlan } | { ok: false; reason: string; reasonZh: string } {
	const targetDir = options.targetDir
		? canonicalDir(options.targetDir)
		: record.parentPath
			? canonicalDir(record.parentPath)
			: canonicalDir(record.root);
	const isNested = canonicalDir(targetDir) !== canonicalDir(record.root);
	// 嵌套部门目标固定走三路 --no-ff 保基线；显式 squash 无法满足要求，必须在任何 git add/commit/merge
	// 或目录清理之前就返回，避免「用户以为压平了、实际被静默改成 no-ff」且隔离目录已被快照提交。
	if (isNested && options.strategy === "squash") {
		return {
			ok: false,
			reason: `nested department targets (${targetDir}) always use a --no-ff three-way merge to preserve sibling branch baselines; squash is not supported. Retry with --no-ff or without a strategy; isolation directory ${record.path} and branch ${record.branch} are untouched.`,
			reasonZh: `嵌套部门目标（${targetDir}）固定使用 --no-ff 三路合并以保住并行兄弟分支基线，不支持 squash。请改用 --no-ff 或省略策略后重试；隔离目录 ${record.path} 与分支 ${record.branch} 均未改动。`,
		};
	}
	return { ok: true, plan: { targetDir, isNested, strategy: isNested ? "no-ff" : (options.strategy ?? "squash") } };
}

export function mergeWorktree(
	record: WorktreeRecord,
	options: {
		/** 默认 false：目标目录存在未提交项目改动时先拒绝合并，避免破坏工作区或污染改动归因。 */
		allowDirtyMain?: boolean;
		/** 可选合并目标目录（缺省优先使用 `record.parentPath`，否则回退根仓库 `record.root`）。 */
		targetDir?: string;
		/**
		 * 合并策略：
		 * - 嵌套部门目标（`isNestedTarget === true`）固定使用 `"no-ff"` 三路合并，保护在途下属工作树与 `sync` 的公共祖先基线；
		 *   显式传 `"squash"` 会在任何 Git/目录变更前被拒绝并保留现场，不会静默降级；
		 * - 根主分支目标（`isNestedTarget === false`）默认使用 `"squash"` 生成 1 条干净的单亲线性提交（也可显式传 `"no-ff"`）。
		 * 判定统一由 {@link resolveMergeTarget} 给出，与实际预检同源。
		 */
		strategy?: WorktreeMergeStrategy;
		/** 可选提交信息（未传时按工作树类型与 `taskId` 自动生成）。 */
		message?: string;
	} = {},
): {
	ok: boolean;
	commit?: string;
	/**
	 * 本次成功合并是否真的产出了新提交：
	 * - squash 由「有没有暂存差异/有没有真的 commit」本地判定，不依赖任何额外读 HEAD；
	 * - no-ff 只在合并前后都读到可靠完整 OID 时才比较，否则为 `undefined`（状态未知，不影响合并与清理）；
	 * - `false` 只说明「这次没产生提交」，不能推断该分支历史已合入目标分支。
	 */
	newCommit?: boolean;
	/**
	 * 合并成功后隔离分支相对基线仍独有的提交数（`base..HEAD`）：
	 * - `0`：该分支历史已在基线里（正常 no-ff、已是祖先、空分支）；
	 * - `> 0`：还有独有提交——squash 不改变分支祖先关系，所以「零提交 squash」与「真实 squash」都会大于 0；
	 * - `undefined`：缺可信基线或查询失败（未证实，调用方按保守处理）。
	 */
	unmergedCommits?: number;
	reason?: string;
	/** `reason` 的迁移前中文原文（模型侧只取 `reason`）。 */
	reasonZh?: string;
	conflicting?: string[];
	/** 被 `.gitignore` 挡住、没进入合并提交的交付物（不阻断合并，只决定是否保留现场）。 */
	ignored?: string[];
	/** `ignored` 超出台账上限时剩余条数。 */
	ignoredMore?: number;
	/** 交付物检测本身是否成功；false 表示「不知道有没有交付物」，不能当成「没有」。 */
	ignoredOk?: boolean;
} {
	if (!record.base) {
		return {
			ok: false,
			reason: "the legacy worktree has no baseline record from creation; check the branch and merge manually first.",
			reasonZh: "旧 worktree 缺少创建时的基线记录，请先核对分支并手动合并。",
		};
	}
	const resolved = resolveMergeTarget(record, {
		...(options.targetDir ? { targetDir: options.targetDir } : {}),
		...(options.strategy ? { strategy: options.strategy } : {}),
	});
	if (!resolved.ok) return { ok: false, reason: resolved.reason };
	const targetDir = resolved.plan.targetDir;
	const isNestedTarget = resolved.plan.isNested;
	const targetLabel = isNestedTarget ? "the parent department worktree" : "the main directory";
	const targetLabelZh = isNestedTarget ? "上级部门工作树" : "主目录";
	if (!existsSync(targetDir)) {
		return {
			ok: false,
			reason: `${targetLabel} does not exist (${targetDir}); cannot merge back into ${record.base}.`,
			reasonZh: `${targetLabelZh}不存在（${targetDir}），无法合并回 ${record.base}。`,
		};
	}
	// 目标目录停在一次没做完的操作上时，任何 git merge 都只会回一句含糊的
	// "Merging is not possible because you have unmerged files."，用户分不清是自己哪一步做错了。
	// 这一步必须排在分支校验之前：rebase 现场里目标目录是 detached HEAD，先报「切回 main」
	// 会把人引去 `git switch main`，把 rebase 现场连根拔掉。也排在下面 `git add`/`commit` 之前，
	// 否则 abort 后第二次调用会撞上「隔离目录已被提交过」之类的连带失败。
	const pending = pendingState(targetDir);
	if (pending) {
		const reason = pendingReason(targetDir, pending, false, undefined, undefined, { en: targetLabel, zh: targetLabelZh });
		return { ok: false, reason: reason.en, reasonZh: reason.zh, conflicting: pending.conflicting };
	}
	const active = currentBranch(targetDir);
	if (active !== record.base) {
		return {
			ok: false,
			reason: `the baseline is ${record.base} but ${targetLabel} is on ${active ?? "detached HEAD"}; switch back to ${record.base} before merging.`,
			reasonZh: `基线是 ${record.base}，${targetLabelZh}当前是 ${active ?? "detached HEAD"}；切回 ${record.base} 后再合并。`,
		};
	}
	if (!options.allowDirtyMain) {
		const dirty = dirtyProjectFiles(targetDir);
		if (!dirty.ok) {
			return {
				ok: false,
				reason: `cannot read the working tree status of ${targetLabel}; merge aborted to avoid destroying uncommitted changes.`,
				reasonZh: `读不到${targetLabelZh}工作区状态，为避免破坏未提交改动已中止合并。`,
			};
		}
		if (dirty.files.length > 0) {
			const total = dirty.files.length + dirty.more;
			const listed = dirty.files.map((file) => `- ${file}`).join("\n");
			const extra = dirty.more > 0 ? `\n- ... (${dirty.more} more files not listed)` : "";
			const extraZh = dirty.more > 0 ? `\n- ...（另有 ${dirty.more} 个文件未列出）` : "";
			return {
				ok: false,
				reason: `${targetLabel} has uncommitted changes (${total} files); merge refused to avoid destroying the worktree or polluting change attribution. Commit, stash or clean up in ${targetLabel} first, then retry:\n${listed}${extra}`,
				reasonZh: `${targetLabelZh}存在未提交的改动（共 ${total} 个文件），为避免破坏工作区或污染改动归因，已拒绝合并。请先在${targetLabelZh}提交、暂存或清理后再重试：\n${listed}${extraZh}`,
			};
		}
	}
	if (!existsSync(record.path)) {
		return { ok: false, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
	}
	// 隔离目录自己也可能停在一次没做完的 Git 操作上（成员在 worktree 里 merge/rebase 时退出）。
	// 这时 `git add -A` 会把冲突标记当成「已解决」暂存，`commit --only` 再失败，之后每次重试都卡在同一处；
	// 先认出现场并拒绝，隔离目录与目标目录都不动。这一步要排在分支校验之前：rebase 现场里 HEAD 本来就是 detached。
	const innerPending = pendingState(record.path);
	if (innerPending) {
		const reason = pendingReason(record.path, innerPending, false, undefined, undefined, {
			en: "the isolation directory",
			zh: "隔离目录",
		});
		return { ok: false, reason: reason.en, reasonZh: reason.zh };
	}
	const actualRepo = repoRoot(record.path);
	if (!actualRepo || canonicalDir(actualRepo) !== canonicalDir(record.path) || currentBranch(record.path) !== record.branch) {
		return {
			ok: false,
			reason: `the actual branch of the worktree does not match the record: ${record.path} (expected ${record.branch})`,
			reasonZh: `worktree 的实际分支与记录不符：${record.path}（预期 ${record.branch}）`,
		};
	}
	// --no-ff 会带入分支的历史，即使状态文件后来被删掉。
	const history = git(record.path, ["log", "--full-history", "-m", "-1", "--format=%H", `refs/heads/${record.base}..HEAD`, "--", ...STATE_PATHSPECS]);
	if (!history.ok) {
		return { ok: false, reason: history.stderr || "cannot read the worktree commit history", reasonZh: history.stderr || "读不到 worktree 提交历史" };
	}
	if (history.stdout) {
		return {
			ok: false,
			reason: "the branch contains commits that touch Steward state; the worktree was kept. Handle those commits before merging.",
			reasonZh: "分支含有 Steward 状态的提交，已保留工作树。请处理这些提交后再合并。",
		};
	}
	// 先记下 ignored 交付物：add/commit 看不见它们，合并完 worktree 一删就永久消失。
	const ignored = ignoredArtifacts(record.path);
	// 合并失败时要说清楚隔离分支上的提交到底发没发生，所以得在这里留痕。
	let committedNow = false;
	const status = git(record.path, ["status", "--porcelain", "--", ...PROJECT_PATHS]);
	if (!status.ok) {
		return { ok: false, reason: status.stderr || "cannot read worktree status", reasonZh: status.stderr || "读不到 worktree 状态" };
	}
	if (status.stdout) {
		const added = git(record.path, ["add", "-A", "--", ...PROJECT_PATHS]);
		if (!added.ok) {
			return { ok: false, reason: `git add failed: ${added.stderr}`, reasonZh: `git add 失败：${added.stderr}` };
		}
		const committed = git(record.path, ["commit", "--only", "-m", `steward: ${record.taskId}`, "--", ...PROJECT_PATHS]);
		if (!committed.ok) {
			return {
				ok: false,
				reason: `commit failed: ${committed.stderr || committed.stdout}`,
				reasonZh: `提交失败：${committed.stderr || committed.stdout}`,
			};
		}
		committedNow = true;
	}
	if (currentBranch(targetDir) !== record.base) {
		return {
			ok: false,
			reason: `${targetLabel} has switched branches; return to ${record.base} before merging.`,
			reasonZh: `${targetLabelZh}已切换分支，请回到 ${record.base} 再合并。`,
		};
	}
	const effectiveStrategy: WorktreeMergeStrategy = resolved.plan.strategy;
	const customMsg = options.message?.trim();
	const defaultNoFfMsg = `steward: merge ${record.taskId}`;
	const defaultSquashMsg =
		record.kind === "department" && record.department
			? `steward(${record.department}): merge the "${record.department}" department result (${record.taskId})`
			: `steward: ${record.taskId}`;
	const commitMessage = customMsg || (effectiveStrategy === "squash" ? defaultSquashMsg : defaultNoFfMsg);
	// squash 的真假完全由本地可见的状态（暂存差异 / commit 退出码）判定；no-ff 才需要前后对比完整 OID。
	// 读 HEAD 只用于展示与 no-ff 的比较，读不到时绝不阻断合并，也不参与 squash 的真假判断。
	const preOid = effectiveStrategy === "no-ff"
		? (() => {
				const headBefore = git(targetDir, ["rev-parse", "HEAD"]);
				return headBefore.ok ? headBefore.stdout.trim() : undefined;
			})()
		: undefined;
	// 合并后隔离分支相对基线仍独有的提交数：给调用方区分「分支本来就是空的/已合入」与「还有空提交/净零改动这类独有历史」。
	// squash 不会让分支提交成为基线祖先，因此必须在合并之后重新查，不能复用合并前的值。
	const unmergedCommits = (): number | undefined => countAheadCommits(record.path, record, "HEAD");

	if (effectiveStrategy === "squash") {
		const squashed = git(targetDir, ["merge", "--squash", `refs/heads/${record.branch}`]);
		if (squashed.ok) {
			// 只看项目路径：主目录里预暂存的 `.pi/steward/*` 被 dirtyProjectFiles 排除在外，
			// 若这里按全索引判「有没有暂存」，就会把用户没打算提交的状态文件一并卷进 squash 提交。
			const hasStaged = !git(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]).ok;
			if (!hasStaged) {
				const squashMsgPath = git(targetDir, ["rev-parse", "--git-path", "SQUASH_MSG"]);
				if (squashMsgPath.ok && squashMsgPath.stdout.trim()) {
					rmSync(resolve(targetDir, squashMsgPath.stdout.trim()), { force: true });
				}
				const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
				return {
					ok: true,
					commit: sha.stdout || undefined,
					newCommit: false,
					unmergedCommits: unmergedCommits(),
					ignored: ignored.files,
					ignoredMore: ignored.more,
					ignoredOk: ignored.ok,
				};
			}
			const committed = git(targetDir, ["commit", "--only", "-m", commitMessage, "--", ...PROJECT_PATHS]);
			if (committed.ok) {
				const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
				return {
					ok: true,
					commit: sha.stdout || undefined,
					newCommit: true,
					unmergedCommits: unmergedCommits(),
					ignored: ignored.files,
					ignoredMore: ignored.more,
					ignoredOk: ignored.ok,
				};
			}
			git(targetDir, ["reset", "--merge"]);
			return { ok: false, reason: (committed.stderr || committed.stdout || "squash commit failed").trim(), conflicting: [] };
		}
		const after = pendingState(targetDir);
		if (after) {
			const detail = (squashed.stderr || squashed.stdout || "merge failed").trim();
			return {
				ok: false,
				...pendingReasonPair(targetDir, after, true, detail, { taskId: record.taskId, committed: committedNow }, {
					en: targetLabel,
					zh: targetLabelZh,
				}),
				conflicting: after.conflicting,
			};
		}
		return { ok: false, reason: (squashed.stderr || squashed.stdout || "merge failed").trim(), conflicting: [] };
	}

	const merged = git(targetDir, ["merge", "--no-ff", "-m", commitMessage, `refs/heads/${record.branch}`]);
	if (merged.ok) {
		const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
		// 只有前后都读到完整 OID 才敢下结论；任一不可读（如仓库状态损坏）就是「状态未知」。
		const headAfter = git(targetDir, ["rev-parse", "HEAD"]);
		const afterOid = headAfter.ok ? headAfter.stdout.trim() : undefined;
		const newCommit = preOid && afterOid ? afterOid !== preOid : undefined;
		return {
			ok: true,
			commit: sha.stdout || undefined,
			newCommit,
			unmergedCommits: unmergedCommits(),
			ignored: ignored.files,
			ignoredMore: ignored.more,
			ignoredOk: ignored.ok,
		};
	}
	// 失败不一定是冲突：脏工作区、hook、权限、Git 配置都会让 merge 退出。
	// 先按**实际落下的现场**判定，只有真留下 MERGE_HEAD / unmerged 条目才敢说「本次冲突」，
	// 其余情形原样透传 git 的原始输出（自造文案会把用户引到错误的方向）。
	const after = pendingState(targetDir);
	if (after) {
		const detail = (merged.stderr || merged.stdout || "merge failed").trim();
		return {
			ok: false,
			...pendingReasonPair(targetDir, after, true, detail, { taskId: record.taskId, committed: committedNow }, {
					en: targetLabel,
					zh: targetLabelZh,
				}),
			conflicting: after.conflicting,
		};
	}
	return { ok: false, reason: (merged.stderr || merged.stdout || "merge failed").trim(), conflicting: [] };
}

/**
 * 将上级基线分支最新提交合入当前隔离/部门工作树（`worktree sync`）：
 * - 上级分支已是当前分支祖先时直接返回 `alreadyUpToDate: true`；
 * - 发生冲突时不 abort，将冲突现场保留在 `record.path` 供负责人在本部门工作树内自解。
 */
export function syncWorktree(
	record: WorktreeRecord,
	options: { fromBranch?: string; allowDirty?: boolean } = {},
): {
	ok: boolean;
	alreadyUpToDate?: boolean;
	commit?: string;
	fromBranch?: string;
	reason?: string;
	/** `reason` 的迁移前中文原文（模型侧只取 `reason`）。 */
	reasonZh?: string;
	conflicting?: string[];
} {
	const fromBranch = (options.fromBranch ?? record.base).trim();
	if (!fromBranch) {
		return { ok: false, reason: "the upstream baseline branch name is missing; cannot run sync.", reasonZh: "缺少上级基线分支名，无法执行 sync。" };
	}
	if (!existsSync(record.path)) {
		return { ok: false, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
	}
	const innerPending = pendingState(record.path);
	if (innerPending) {
		return {
			ok: false,
			fromBranch,
			...pendingReasonPair(record.path, innerPending, false, undefined, undefined, {
				en: "the current worktree",
				zh: "当前工作树",
			}),
			conflicting: innerPending.conflicting,
		};
	}
	const actualRepo = repoRoot(record.path);
	if (!actualRepo || canonicalDir(actualRepo) !== canonicalDir(record.path) || currentBranch(record.path) !== record.branch) {
		return {
			ok: false,
			fromBranch,
			reason: `the actual branch of the worktree does not match the record: ${record.path} (expected ${record.branch})`,
			reasonZh: `worktree 的实际分支与记录不符：${record.path}（预期 ${record.branch}）`,
		};
	}
	if (!git(record.root, ["show-ref", "--verify", "--quiet", `refs/heads/${fromBranch}`]).ok) {
		return {
			ok: false,
			fromBranch,
			reason: `the upstream baseline branch does not exist: ${fromBranch}`,
			reasonZh: `上级基线分支不存在：${fromBranch}`,
		};
	}
	if (!options.allowDirty) {
		const dirty = dirtyProjectFiles(record.path);
		if (!dirty.ok) {
			return {
				ok: false,
				fromBranch,
				reason: "cannot read the current worktree status; sync aborted to avoid overwriting uncommitted changes.",
				reasonZh: "读不到当前工作树状态，为避免覆盖未提交改动已中止 sync。",
			};
		}
		if (dirty.files.length > 0) {
			const total = dirty.files.length + dirty.more;
			const listed = dirty.files.map((file) => `- ${file}`).join("\n");
			const extra = dirty.more > 0 ? `\n- ... (${dirty.more} more files not listed)` : "";
			const extraZh = dirty.more > 0 ? `\n- ...（另有 ${dirty.more} 个文件未列出）` : "";
			return {
				ok: false,
				fromBranch,
				reason: `the current worktree has uncommitted changes (${total} files); commit or clean up first, then run sync:\n${listed}${extra}`,
				reasonZh: `当前工作树存在未提交改动（共 ${total} 个文件），请先提交或清理后再执行 sync：\n${listed}${extraZh}`,
			};
		}
	}
	if (git(record.path, ["merge-base", "--is-ancestor", `refs/heads/${fromBranch}`, "HEAD"]).ok) {
		const sha = git(record.path, ["rev-parse", "--short", "HEAD"]);
		return { ok: true, alreadyUpToDate: true, fromBranch, commit: sha.stdout || undefined };
	}
	const synced = git(record.path, [
		"merge",
		"--no-edit",
		"-m",
		`steward: sync ${record.taskId} from ${fromBranch}`,
		`refs/heads/${fromBranch}`,
	]);
	if (synced.ok) {
		const sha = git(record.path, ["rev-parse", "--short", "HEAD"]);
		return { ok: true, alreadyUpToDate: false, fromBranch, commit: sha.stdout || undefined };
	}
	const after = pendingState(record.path);
	if (after) {
		const detail = (synced.stderr || synced.stdout || "sync failed").trim();
		return {
			ok: false,
			fromBranch,
			...pendingReasonPair(record.path, after, true, detail, undefined, {
				en: "the current worktree",
				zh: "当前工作树",
			}),
			conflicting: after.conflicting,
		};
	}
	return { ok: false, fromBranch, reason: (synced.stderr || synced.stdout || "sync failed").trim(), conflicting: [] };
}

/**
 * 主目录的未合并索引（`git diff --diff-filter=U`）：冲突文件的完整清单。
 *
 * 合并停在半路时这里非空；工作区干净时为空数组，命令跑不通也按「没有」返回。
 */
function unmergedFiles(root: string): string[] {
	const listed = git(root, ["diff", "--name-only", "--diff-filter=U", "-z"]);
	return listed.ok ? splitNul(listed.stdout) : [];
}

/**
 * 主目录里「上一次操作没做完」的现场类型。
 *
 * merge / rebase / cherry-pick 都会把索引留在 unmerged 状态，但收尾动作完全不同：
 * 一律建议 `git merge --abort` 会在 rebase 现场里给出错的命令，所以必须分开认。
 */
type PendingState =
	| { kind: "merge"; conflicting: string[] }
	| { kind: "squash"; conflicting: string[] }
	| { kind: "rebase"; conflicting: string[] }
	| { kind: "am"; conflicting: string[] }
	| { kind: "cherry-pick"; conflicting: string[] }
	| { kind: "revert"; conflicting: string[] }
	| { kind: "unmerged"; conflicting: string[] };

/** 主目录里是否存在 Git 的某个标记路径。 */
function markerExists(root: string, name: string): boolean {
	const located = git(root, ["rev-parse", "--git-path", name]);
	const gitPath = located.ok ? located.stdout.trim() : "";
	// 链接 checkout（`<root>/.git` 是文件、submodule 等）下 git 给的是**绝对路径**，
	// 不能再拼一次 root；`resolve` 两种形态都对。
	return Boolean(gitPath) && existsSync(resolve(root, gitPath));
}

/**
 * 批量 cherry-pick / revert 的 sequencer 队列类型。
 *
 * `--no-commit` 批量挑拣冲突时不会写 CHERRY_PICK_HEAD；冲突清空后工作区干净，单条标记和
 * unmerged 索引都看不出现场，只有 sequencer/todo 还在。首条有效动作决定是 pick 还是 revert。
 */
function sequencerKind(root: string): "cherry-pick" | "revert" | undefined {
	const located = git(root, ["rev-parse", "--git-path", "sequencer/todo"]);
	const todoPath = located.ok ? located.stdout.trim() : "";
	if (!todoPath) return undefined;
	let todo: string;
	try {
		todo = readFileSync(resolve(root, todoPath), "utf8");
	} catch {
		return undefined;
	}
	for (const line of todo.split("\n")) {
		const verb = line.trim().split(/\s+/)[0];
		if (verb === "pick") return "cherry-pick";
		if (verb === "revert") return "revert";
	}
	return undefined;
}

/**
 * 主目录是不是停在一次没做完的操作上，以及是哪一种。
 *
 * 标记路径一律交给 `git rev-parse --git-path` 解析：worktree / submodule 场景下
 * `<root>/.git` 是指向别处的**文件**，硬拼 `<root>/.git/MERGE_HEAD` 会永远报「不存在」。
 * 批量 cherry-pick / revert 的单条标记在 `--no-commit` 阶段可能缺失，补查 sequencer/todo。
 * 一个标记都认不出、索引却仍有 unmerged 条目时，只报「拿不准」，不替用户猜 abort 参数。
 */
function pendingState(root: string): PendingState | undefined {
	const conflicting = unmergedFiles(root);
	if (markerExists(root, "MERGE_HEAD")) return { kind: "merge", conflicting };
	if (markerExists(root, "SQUASH_MSG") && conflicting.length > 0) return { kind: "squash", conflicting };
	// `REBASE_HEAD` 会被 `git rebase --quit`/中断残留，不能单独当现场标记；
	// 真正的 rebase 全程必有 rebase-merge（merge 后端）或 rebase-apply（am 后端）之一。
	if (markerExists(root, "rebase-merge")) return { kind: "rebase", conflicting };
	if (markerExists(root, "rebase-apply")) {
		// `git am` 也用 `rebase-apply` 目录：有 `applying`、无 `rebasing` 的是 am session。
		// 这种现场执行 `git rebase --abort` 会直接 fatal（现场还挂着），只能 `git am --abort`。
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

/** 每种现场对应的收尾命令；`unmerged` 认不出来源，故意不给命令。 */
const ABORT_COMMAND: Record<Exclude<PendingState["kind"], "unmerged">, string> = {
	merge: "git merge --abort",
	squash: "git reset --merge",
	rebase: "git rebase --abort",
	am: "git am --abort",
	"cherry-pick": "git cherry-pick --abort",
	revert: "git revert --abort",
};

/**
 * 带中止动作的提示。路径一律丢给 `shellJoin` 加引号拼，
 * 含空格/引号的目录才不会拼出一条执行即错的命令。
 */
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

/** 本次 merge 失败时，隔离目录到底有没有因此多出一条提交 —— 文案必须照实说。 */
interface IsolationCommit {
	taskId: string;
	committed: boolean;
}

const MAIN_DIRECTORY_LABEL: BilingualMessage = { en: "the main directory", zh: "主目录" };

/**
 * 把现场状态写成给人看的 reason（英文给模型，中文原文给命令路径）；
 * `producedNow` 区分「本次 merge 刚踩出来的」与「上次留下的」。
 */
function pendingReason(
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
		// 有现场但没有冲突文件（比如 pre-merge-commit hook 拦下）：还不能断言是内容冲突。
		const headlineEn = state.conflicting.length
			? `this merge hit conflicts; the state was kept${markedEn}`
			: `the merge did not finish; Git left the state behind${markedEn}`;
		const headlineZh = state.conflicting.length ? `本次合并产生冲突，已保留现场${markedZh}` : `合并未完成，Git 已留下现场${markedZh}`;
		const isoNoteEn = isolation
			? isolation.committed
				? `the changes were committed in the isolation directory as steward: ${isolation.taskId} (not merged)`
				: "the isolation directory had no uncommitted changes (no new commit)"
			: "";
		const isoNoteZh = isolation
			? isolation.committed
				? `已在隔离目录把改动提交为 steward: ${isolation.taskId}（未合并）`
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

/** 结果对象要的一对字段：`reason` 给模型，`reasonZh` 给命令路径。 */
function pendingReasonPair(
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

/**
 * 删掉隔离期的临时分支。
 *
 * 隔离目录被异常退出或人工删除、而 `.git/worktrees` 里的登记还在时，`git branch -D` 会一直回
 * "cannot delete branch ... used by worktree"。先只移除「目标」这条已缺失的登记再重试。
 * 绝不能用 `git worktree prune`：它会把其它无关的失联登记一起清掉；`git worktree remove`
 * 对目录已缺失的路径也能精确移除该登记。仍然失败就如实上报（可能真被别的活 worktree 占用）。
 */
function deleteWorktreeBranch(
	root: string,
	branch: string,
	checkoutPath: string,
): { ok: boolean; reason?: string; reasonZh?: string } {
	if (!git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok) return { ok: true };
	const deleted = git(root, ["branch", "-D", branch]);
	if (deleted.ok) return { ok: true };
	// 只对「确实已缺失」的目标移除登记；目录还在时交给上层报占用，绝不能删活工作树。
	if (!existsSync(checkoutPath)) git(root, ["worktree", "remove", "--force", checkoutPath]);
	const retried = git(root, ["branch", "-D", branch]);
	return retried.ok
		? { ok: true }
		: { ok: false, reason: retried.stderr || deleted.stderr || "branch delete failed", reasonZh: retried.stderr || deleted.stderr || "分支删除失败" };
}

/** 合并成功或明确丢弃后清理，任何失败都保留任务索引供重试。 */
export function removeWorktree(
	record: WorktreeRecord,
	options: { force?: boolean; teamName?: string } = {},
): { ok: boolean; reason?: string; reasonZh?: string } {
	const force = options.force === true;
	// 归一化后再比：软链接工作区、macOS 的 /var→/private/var 等情形下 raw 字符串相等并不代表指向不同的仓库，
	// 裸比会把正常 worktree 误报成「实际分支与记录不符」而拒删。与 mergeWorktree/dropWorktree 同一判据。
	// 先取 realpath（目录还在时才解析得到软链的真实落点），后面删目录后仍要用它推导任务索引文件。
	const canonicalPath = canonicalDir(record.path);
	const actualRepo = repoRoot(record.path);
	if (
		!force &&
		record.branch &&
		existsSync(record.path) &&
		(!actualRepo || canonicalDir(actualRepo) !== canonicalPath || currentBranch(record.path) !== record.branch)
	) {
		return {
			ok: false,
			reason: `the actual branch of the worktree does not match the record: ${record.path} (expected ${record.branch})`,
			reasonZh: `worktree 的实际分支与记录不符：${record.path}（预期 ${record.branch}）`,
		};
	}
	if (existsSync(record.path)) {
		const removed = git(record.root, ["worktree", "remove", "--force", record.path]);
		if (!removed.ok && existsSync(record.path)) {
			const registered = git(record.root, ["worktree", "list", "--porcelain", "-z"]).stdout
				.split("\0\0")
				.some((entry) => {
					const line = entry.split("\0")[0] ?? "";
					if (!line.startsWith("worktree ")) return false;
					// git 记的登记路径可能是原始写法（软链入口、分节符差异），一律归一化后再比。
					return canonicalDir(line.slice("worktree ".length)) === canonicalDir(record.path);
				});
			if (!registered || force) {
				try {
					rmSync(record.path, { recursive: true, force: true });
					// 同样只移除目标登记：`worktree prune` 会连带清掉无关的失联登记。
					git(record.root, ["worktree", "remove", "--force", record.path]);
				} catch (error) {
					return { ok: false, reason: (error as Error).message };
				}
			} else {
				return {
					ok: false,
					reason: removed.stderr || "git worktree remove failed",
					reasonZh: removed.stderr || "worktree remove 失败",
				};
			}
		}
	} else {
		// 目录已被手工删除但 `.git/worktrees/<name>` 登记可能仍在：即使分支已被删也要清掉这条失联登记，
		// 否则后续同名 rebuild 时 `git worktree add` 会因登记冲突失败。只针对当前 path，不动无关登记。
		git(record.root, ["worktree", "remove", "--force", record.path]);
	}
	// 只删隔离临时分支（默认团队 `steward/`、命名团队 `steward-team/<team>/`），绝不误删用户的主干或特性分支。
	if (record.branch && isWorktreeBranch(record.branch, options.teamName)) {
		const deleted = deleteWorktreeBranch(record.root, record.branch, record.path);
		if (!deleted.ok) {
			return { ok: false, reason: deleted.reason ?? "branch delete failed", reasonZh: deleted.reasonZh ?? "分支删除失败" };
		}
	}
	try {
		// `recordFile` 由记录路径的目录层级推导（`<state>/worktrees/<slug>` → `<state>/worktree-index/<slug>.json`）：
		// 记录里带软链成分时推导到的是另一处，因此把 realpath 也兜一遍，保证登记一定被清掉。
		for (const candidate of new Set([record.path, canonicalPath])) {
			rmSync(recordFile(candidate), { force: true });
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	}
}

/** 清理损坏或失去对应 checkout 的残留 worktree-index 文件（非 git 仓库下同时清理孤儿目录）。 */
export function pruneStaleWorktreeArtifacts(dir: string, teamName: string = DEFAULT_TEAM): number {
	const root = repoRoot(dir) ?? dir;
	const isGit = Boolean(repoRoot(dir));
	let pruned = 0;
	const states = candidateStateDirs(dir, teamName);
	for (const state of states) {
		const indexDir = join(state, "worktree-index");
		if (existsSync(indexDir)) {
			for (const entry of readdirSync(indexDir)) {
				const stem = entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				const checkoutPath = join(state, "worktrees", stem);
				if (existsSync(checkoutPath)) continue;
				// checkout 没了但临时分支还在：索引是 taskId / 基线与残留分支之间唯一的线索，删掉后未合入
				// 提交就成了 list/show/drop 都看不见的孤儿分支（再建同名任务还会撞分支）。分支真正删掉
				// 之后（drop/merge 收尾），下一次清理才会回收索引。
				if (isGit && git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${worktreeBranch(stem, teamName)}`]).ok) continue;
				try {
					rmSync(join(indexDir, entry), { recursive: true, force: true });
					pruned += 1;
				} catch {
					// 留给上层 worktreeArtifacts 复核。
				}
			}
		}
		const worktreesDir = join(state, "worktrees");
		if (existsSync(worktreesDir)) {
			for (const entry of readdirSync(worktreesDir)) {
				const claim = isClaimArtifactName(entry);
				// git 仓库下的 checkout 目录归下面的 worktree 登记逻辑管，这里只回收占位残骸。
				if (isGit && !claim) continue;
				const target = join(worktreesDir, entry);
				// 活着持有者的占位一个都不碰；stale/gone（崩溃残骸、PID 复用、被建成目录的 EISDIR）才回收。
				// 判读本身也可能抛（EACCES）：一次读不动不该让整轮清理中断，更不该让 drop --force /
				// coordinator 的收尾停在半路，跳过它继续回收其余残骸。
				if (claim) {
					// 判读与回收必须分两步各自原子：判完到 rm 之间原持有者可能已释放、别人立刻用 `wx`
					// 建了活占位，直接 rmSync 会把刚建立的活占位删掉（两个进程同时走进 `git worktree add`）。
					// 这里沿用 claimWorktree 的夺权步骤：先记下判读时那一份的指纹，rename 到独占名，
					// 确认搬走的仍是它才删；搬走的不是，用硬链接原子还回（EEXIST 即让出）。
					let judged: { raw: string; ino: number } | null;
					let verdict: "live" | "stale" | "gone";
					try {
						judged = claimIdentity(target);
						verdict = claimVerdict(target);
					} catch {
						continue;
					}
					if (verdict === "live") continue;
					const seized = `${target}.pruned.${process.pid}`;
					// 单测用它把「判完到动手」的窗口撑开，好让第三方在这段时间重建活占位（见 worktree.mjs）。
					const delayMs = Number(process.env.PI_STEWARD_TEST_PRUNE_DELAY_MS ?? 0);
					if (delayMs > 0) sleepSync(delayMs);
					try {
						renameSync(target, seized);
					} catch {
						// 别人先夺走/先删掉：不碰，回合结束。
						continue;
					}
					// `judged` 为 null 只可能是 EISDIR（占位名被建成目录，永远算残骸），此时按目录本身认领。
					const stillOurs = judged === null ? claimIsDirectory(seized) : sameClaim(seized, judged);
					if (!stillOurs) {
						try {
							linkSync(seized, target);
							rmSync(seized, { force: true });
						} catch {
							// 还回失败只留一个 seized 残骸（下次 prune 按指纹回收），绝不动第三方的活占位。
						}
						continue;
					}
					try {
						rmSync(seized, { recursive: true, force: true });
						pruned += 1;
					} catch {
						// 留给上层复核。
					}
					continue;
				}
				try {
					rmSync(target, { recursive: true, force: true });
					pruned += 1;
				} catch {
					// 留给上层复核。
				}
			}
		}
	}
	if (isGit) {
		// 只清理 Steward 自己 `worktrees/<stem>` 下、目录已缺失的登记。仓库级 `git worktree prune` 会连带
		// 清掉用户挪走的普通工作树登记，公开 prune/clear 绝不能造成这种副作用。
		const ownedDirs = states.map((state) => join(state, "worktrees"));
		const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
		if (listed.ok) {
			for (const entry of listed.stdout.split("\0\0")) {
				const line = entry.split("\0")[0] ?? "";
				if (!line.startsWith("worktree ")) continue;
				const checkout = line.slice("worktree ".length);
				if (existsSync(checkout) || !ownedDirs.some((owned) => dirname(checkout) === owned)) continue;
				git(root, ["worktree", "remove", "--force", checkout]);
			}
		}
	}
	return pruned;
}

function countAheadCommits(cwd: string, record: WorktreeRecord, targetRef: string): number | undefined {
	let baselineRef: string | undefined;
	if (record.base && git(record.root, ["show-ref", "--verify", "--quiet", `refs/heads/${record.base}`]).ok) {
		baselineRef = `refs/heads/${record.base}`;
	} else if (record.baseCommit && git(record.root, ["rev-parse", "--verify", "--quiet", record.baseCommit]).ok) {
		baselineRef = record.baseCommit;
	}
	if (!baselineRef) return undefined;
	const res = git(cwd, ["rev-list", "--count", `${baselineRef}..${targetRef}`]);
	if (!res.ok) return undefined;
	const count = Number(res.stdout.trim());
	return Number.isFinite(count) && count >= 0 ? count : undefined;
}

/**
 * 检查一条隔离 worktree 是否仍然「有效」（存在未提交改动、未合入基线的提交或被忽略交付物）。
 *
 * 判定保守：缺基线、分支不匹配或 git 查询失败一律判为 `valid: true` 保留现场，绝不误删未合入成果。
 */
export function inspectWorktreeValidity(record: WorktreeRecord): WorktreeValidity {
	const dirExists = existsSync(record.path);
	if (!dirExists) {
		if (record.branch && git(record.root, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`]).ok) {
			const ahead = countAheadCommits(record.root, record, `refs/heads/${record.branch}`);
			if (ahead === undefined) {
				return {
					valid: true,
					reason: "the directory is gone but the baseline is unknown; keeping the branch conservatively",
					reasonZh: "目录已不存在但基线未知，保守保留分支",
					exists: false,
					dirty: false,
					aheadCommits: 0,
					unknownBaseline: true,
				};
			}
			if (ahead > 0) {
				return {
					valid: true,
					reason: `the directory is gone but the branch still has ${ahead} unmerged commit(s)`,
					reasonZh: `目录已不存在但分支仍有 ${ahead} 个未合入提交`,
					exists: false,
					dirty: false,
					aheadCommits: ahead,
				};
			}
		}
		return {
			valid: false,
			reason: "the isolation directory is gone and has no unmerged commits",
			reasonZh: "隔离目录已不存在且无未合入提交",
			exists: false,
			dirty: false,
			aheadCommits: 0,
		};
	}

	// 同上：repoRoot(record.path) 与 record.path 必须归一化后比较，否则软链/大小写/分隔符差异会被误判为不符，
	// 进而把仍有交付物的隔离目录当作「永不清理」残留（inspect 判 valid: true）。
	const actualRepo = repoRoot(record.path);
	if (!actualRepo || canonicalDir(actualRepo) !== canonicalDir(record.path) || (record.branch && currentBranch(record.path) !== record.branch)) {
		return {
			valid: true,
			reason: "the directory branch does not match the record; check it manually before clean-up",
			reasonZh: "目录分支与记录不符，请人工核对后处理",
			exists: true,
			dirty: false,
			aheadCommits: 0,
		};
	}

	const status = git(record.path, ["status", "--porcelain", "--", ...PROJECT_PATHS]);
	if (!status.ok) {
		return {
			valid: true,
			reason: "cannot read the worktree status; keeping it conservatively",
			reasonZh: "无法读取 worktree 状态，保守保留",
			exists: true,
			dirty: true,
			aheadCommits: 0,
		};
	}
	const dirty = status.stdout.length > 0;
	const ahead = countAheadCommits(record.path, record, "HEAD");
	if (ahead === undefined) {
		return {
			valid: true,
			reason: "the baseline record is missing; keeping it conservatively",
			reasonZh: "缺少基线记录，保守保留",
			exists: true,
			dirty,
			aheadCommits: 0,
			unknownBaseline: true,
		};
	}
	if (dirty) {
		return {
			valid: true,
			reason: "there are uncommitted changes",
			reasonZh: "存在未提交改动",
			exists: true,
			dirty: true,
			aheadCommits: ahead,
		};
	}
	if (ahead > 0) {
		// `countAheadCommits` 已用 `base..HEAD` 证明这段历史不在基线里：直接保留，不再额外查祖先或 diff 树内容。
		// 空提交、先加后删的净零改动与手工 squash 都可能让树完全一致而提交从未进入基线，越查越容易“证明”错事。
		return {
			valid: true,
			reason: `${ahead} commit(s) are not merged into the baseline`,
			reasonZh: `存在 ${ahead} 个未合入基线的提交`,
			exists: true,
			dirty: false,
			aheadCommits: ahead,
		};
	}
	const ignored = ignoredArtifacts(record.path);
	if (shouldKeepWorktree(ignored)) {
		return {
			valid: true,
			reason: "there are ignored deliverables that never entered a commit (or the list cannot be confirmed); keeping it conservatively",
			reasonZh: "存在未纳入提交的被忽略交付物（或无法确认清单），保守保留",
			exists: true,
			dirty: false,
			aheadCommits: 0,
		};
	}
	return {
		valid: false,
		reason: "no uncommitted changes and no unmerged commits (empty or already merged)",
		reasonZh: "无未提交改动且无未合入提交（空或已合并）",
		exists: true,
		dirty: false,
		aheadCommits: 0,
	};
}

export interface OrphanBranchPruneOptions {
	/** 同时回收「对应团队目录已不存在」的命名团队孤儿分支（默认 true）。 */
	includeDeletedTeams?: boolean;
	/** 扫描全部 steward 团队分支前缀（`steward/*` 与 `steward-team/*`），默认 false。 */
	allTeams?: boolean;
	/** 也识别并清理经 `git cherry` 证明非空净改动已 squash 合入 HEAD 的孤儿分支（默认 false，严格保守）。 */
	includeSquashed?: boolean;
	/** 仅预览分类，不实际删分支（默认 false）。 */
	dryRun?: boolean;
	/** 强制删除全部非活动孤儿分支（仅用于 `/steward team clear --force` / `team delete --force`）。 */
	force?: boolean;
}

export interface OrphanBranchPruneResult {
	/** 已删除（或 dryRun 下计划删除）的祖先已合入孤儿分支。 */
	prunedMerged: string[];
	/** 已删除（或 dryRun 下计划删除）的 squash 净改动已合入孤儿分支。 */
	prunedSquashed: string[];
	/** 仅 force=true 时强制删除的未合入孤儿分支。 */
	prunedForced: string[];
	/** 仍保留的孤儿分支（标注是否检测到净改动已 squash 合入 HEAD）。 */
	kept: Array<{ branch: string; squashed: boolean }>;
}

/** 收集当前仓库所有已登记 worktree（含主仓）正在检出的本地分支，避免任何孤儿清理误碰活动分支。 */
function checkedOutBranches(root: string): Set<string> {
	const out = new Set<string>();
	const head = currentBranch(root);
	if (head) out.add(head);
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	if (!listed.ok || !listed.stdout) return out;
	for (const entry of listed.stdout.split("\0\0")) {
		for (const field of entry.split("\0")) {
			if (field.startsWith("branch refs/heads/")) {
				const name = field.slice("branch refs/heads/".length).trim();
				if (name) out.add(name);
			}
		}
	}
	return out;
}

/**
 * 判断一条非祖先孤儿分支的非空净改动是否已通过 squash 合并进入 `HEAD`：
 * - 先取 `base = merge-base(HEAD, branch)`，若 `branch^{tree} === base^{tree}`（空提交或净零改动）直接返回 `false`，绝不误判；
 * - 再用 `git commit-tree` 构造临时单亲虚拟 squash 提交并用 `git cherry HEAD <sq>` 比对 patch-id，
 *   仅当 Git 明确返回 `- <sq>` 时才返回 `true`（不改动任何 ref、索引或工作区）。
 */
function isSquashMergedIntoHead(root: string, branch: string): boolean {
	const baseRes = git(root, ["merge-base", "HEAD", `refs/heads/${branch}`]);
	const base = baseRes.ok ? baseRes.stdout.trim() : "";
	if (!base) return false;
	const branchTreeRes = git(root, ["rev-parse", `refs/heads/${branch}^{tree}`]);
	const baseTreeRes = git(root, ["rev-parse", `${base}^{tree}`]);
	if (!branchTreeRes.ok || !baseTreeRes.ok) return false;
	const branchTree = branchTreeRes.stdout.trim();
	const baseTree = baseTreeRes.stdout.trim();
	if (!branchTree || !baseTree || branchTree === baseTree) return false;
	const virtualRes = git(root, ["commit-tree", branchTree, "-p", base, "-m", "_"]);
	const virtualCommit = virtualRes.ok ? virtualRes.stdout.trim() : "";
	if (!virtualCommit) return false;
	const cherry = git(root, ["cherry", "HEAD", virtualCommit]);
	if (!cherry.ok || !cherry.stdout) return false;
	return cherry.stdout.split(/\r?\n/).some((line) => line.trim() === `- ${virtualCommit}`);
}

/**
 * 扫描并清理不再关联任何活动 worktree 的 Steward 孤儿临时分支。
 * - 默认严格保守：只删 `HEAD` 的真祖先分支（`git branch -d`），不删未合入或仅外部 squash 的分支；
 * - 默认同时回收「对应团队目录已不存在」的已注销命名团队的已合入孤儿分支（`includeDeletedTeams: true`）；
 * - 显式传 `includeSquashed: true` 时，才删经 `git cherry` 确认非空净改动已 squash 合入 `HEAD` 的孤儿分支；
 * - 显式传 `force: true` 时（仅用于 `--force` 清空/删除团队），强删该团队范围下所有未检出孤儿分支。
 */
export function pruneOrphanStewardBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
	options: OrphanBranchPruneOptions = {},
): OrphanBranchPruneResult {
	const empty: OrphanBranchPruneResult = { prunedMerged: [], prunedSquashed: [], prunedForced: [], kept: [] };
	const root = repoRoot(dir);
	if (!root) return empty;
	const protectedBranches = new Set<string>([...activeBranches, ...checkedOutBranches(root)]);
	const currentPrefix = worktreeBranchPrefix(teamName);
	const includeDeletedTeams = options.includeDeletedTeams ?? true;
	const allTeams = options.allTeams ?? false;
	const includeSquashed = options.includeSquashed ?? false;
	const dryRun = options.dryRun ?? false;
	const force = options.force ?? false;

	const listed = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/steward/", "refs/heads/steward-team/"]);
	if (!listed.ok || !listed.stdout) return empty;

	const prunedMerged: string[] = [];
	const prunedSquashed: string[] = [];
	const prunedForced: string[] = [];
	const kept: Array<{ branch: string; squashed: boolean }> = [];

	for (const line of listed.stdout.split(/\r?\n/)) {
		const branch = line.trim();
		if (!branch || protectedBranches.has(branch)) continue;
		let inScope = false;
		if (allTeams) {
			inScope = branch.startsWith("steward/") || branch.startsWith("steward-team/");
		} else if (branch.startsWith(currentPrefix)) {
			inScope = true;
		} else if (includeDeletedTeams && branch.startsWith("steward-team/")) {
			const otherTeam = branch.slice("steward-team/".length).split("/")[0]?.trim() ?? "";
			if (otherTeam && !teamExists(dir, otherTeam) && !teamExists(root, otherTeam)) {
				inScope = true;
			}
		}
		if (!inScope) continue;

		if (git(root, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]).ok) {
			if (dryRun) {
				prunedMerged.push(branch);
			} else if (git(root, ["branch", "-d", branch]).ok) {
				prunedMerged.push(branch);
			} else {
				kept.push({ branch, squashed: false });
			}
			continue;
		}

		const squashed = isSquashMergedIntoHead(root, branch);
		if (squashed && includeSquashed) {
			if (dryRun) {
				prunedSquashed.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedSquashed.push(branch);
			} else {
				kept.push({ branch, squashed: true });
			}
			continue;
		}
		if (force) {
			if (dryRun) {
				prunedForced.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedForced.push(branch);
			} else {
				kept.push({ branch, squashed });
			}
			continue;
		}
		kept.push({ branch, squashed });
	}
	return { prunedMerged, prunedSquashed, prunedForced, kept };
}

/** 清理已合入当前 HEAD 且不再关联任何活动 worktree 的孤儿临时分支（兼容旧调用方：仅当前团队前缀）。 */
export function pruneMergedOrphanBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
): string[] {
	return pruneOrphanStewardBranches(dir, activeBranches, teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: false,
	}).prunedMerged;
}

/**
 * 清理指定团队名下的孤儿临时分支（供 `/steward team clear` 与 `/steward team delete` 级联回收）：
 * - 默认非 `--force` 模式：回收已合入及净改动已 squash 合入 HEAD 的分支，保留仍有未合入提交的分支；
 * - `--force` 模式：强删该团队前缀下所有未检出的临时分支。
 */
export function pruneTeamOrphanBranches(
	dir: string,
	teamName: string,
	options: { force?: boolean; includeSquashed?: boolean; dryRun?: boolean } = {},
): OrphanBranchPruneResult {
	return pruneOrphanStewardBranches(dir, new Set(), teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: options.includeSquashed ?? true,
		force: options.force ?? false,
		dryRun: options.dryRun ?? false,
	});
}

/** 便利函数：任务名 → worktree 目录（单测与 `/steward worktrees` 都用）。 */
export function worktreeName(path: string): string {
	return basename(path);
}

const PREVIEW_LIMIT = 4000;

function clipPreview(value: string, lang = "en"): string {
	return value.length <= PREVIEW_LIMIT
		? value
		: `${clipText(value, PREVIEW_LIMIT, "")}${
			lang === "zh" ? "\n… 预览已截断，完整 diff 见工作树。" : "\n… preview truncated; see the worktree for the full diff."
		}`;
}

/** 分别预览已提交、已暂存、未暂存与未跟踪的内容（英文摘要给模型，`summaryZh` 存迁移前中文原文）。 */
export function mergeStat(dir: string, base?: string): { summary: string; summaryZh: string; diff: string } {
	const summaries: string[] = [];
	const summariesZh: string[] = [];
	const patches: string[] = [];
	const compare = (title: BilingualMessage, args: string[]) => {
		const stat = git(dir, ["diff", "--no-ext-diff", "--no-textconv", "--stat", ...args, "--", ...PROJECT_PATHS]);
		if (!stat.ok) {
			summaries.push(`${title.en}: cannot read (${stat.stderr})`);
			summariesZh.push(`${title.zh}：无法读取（${stat.stderr}）`);
		}
		if (stat.stdout) {
			summaries.push(`${title.en}:\n${stat.stdout}`);
			summariesZh.push(`${title.zh}：\n${stat.stdout}`);
		}
		const patch = git(dir, ["diff", "--no-ext-diff", "--no-textconv", ...args, "--", ...PROJECT_PATHS]);
		if (patch.stdout) patches.push(`${title.en}:\n${clipPreview(patch.stdout)}`);
	};
	if (base) compare({ en: "committed", zh: "已提交" }, [base, "HEAD"]);
	else {
		summaries.push("committed: no creation baseline, cannot compute.");
		summariesZh.push("已提交：缺少创建基线，无法计算。");
	}
	compare({ en: "staged", zh: "已暂存" }, ["--cached"]);
	compare({ en: "unstaged", zh: "未暂存" }, []);
	const status = git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
	const untracked = status.stdout.split("\0").filter((item) => item.startsWith("?? ")).map((item) => item.slice(3));
	if (!status.ok) {
		summaries.push(`untracked: cannot read (${status.stderr})`);
		summariesZh.push(`未跟踪：无法读取（${status.stderr}）`);
	}
	if (untracked.length) {
		summaries.push(`untracked:\n${untracked.join("\n")}`);
		summariesZh.push(`未跟踪：\n${untracked.join("\n")}`);
		patches.push("untracked:");
		let remaining = PREVIEW_LIMIT;
		for (const name of untracked) {
			const patch = git(dir, ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", name]);
			const text = patch.stdout || `${name} (no text patch to show)`;
			patches.push(clipPreview(text));
			remaining -= text.length;
			if (remaining <= 0) break;
		}
	}
	return {
		summary: `changes:\n${clipPreview(summaries.join("\n") || "(no changes)")}`,
		summaryZh: `改动：\n${clipPreview(summariesZh.join("\n") || "(没有改动)", "zh")}`,
		diff: clipPreview(patches.join("\n")),
	};
}

/** 列出目录下相对 baseRef（默认 HEAD）的所有实际改动及未跟踪文件，自动排除 Steward 状态目录。 */
export function listChangedFiles(dir: string, baseRef?: string): string[] {
	const found = new Set<string>();
	// 一律 `-z`：不带 NUL 时 Git 会把 `中文.ts` 转义成 `"\\344\\270\\255..."` 并加引号，
	// 按行切再 trim 还会吞掉 ` leading.js ` 的前后空格。
	const diff = git(dir, ["diff", "--name-only", "-z", ...(baseRef ? [baseRef] : ["HEAD"]), "--", ...PROJECT_PATHS]);
	if (diff.ok && diff.stdout) {
		for (const file of splitNul(diff.stdout)) found.add(file);
	}
	const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...PROJECT_PATHS]);
	if (untracked.ok && untracked.stdout) {
		for (const file of splitNul(untracked.stdout)) found.add(file);
	}
	return [...found].sort((a, b) => a.localeCompare(b));
}

export interface WorkingTreeSnapshot {
	head?: string;
	files: Set<string>;
}

/** 在主目录写任务开始前拍一份轻量 git 快照，用于任务结束后计算本次新增改动文件。 */
export function snapshotWorkingTree(dir: string): WorkingTreeSnapshot | undefined {
	if (!repoRoot(dir)) return undefined;
	const headRes = git(dir, ["rev-parse", "HEAD"]);
	return {
		head: headRes.ok && headRes.stdout ? headRes.stdout : undefined,
		files: new Set(listChangedFiles(dir)),
	};
}

/** 对比任务前后的主目录 git 快照，返回本轮新提交或新改动/新增的项目文件。 */
export function diffWorkingTreeSnapshot(dir: string, before: WorkingTreeSnapshot): string[] {
	const changed = new Set<string>();
	const afterHead = git(dir, ["rev-parse", "HEAD"]);
	if (before.head && afterHead.ok && afterHead.stdout && before.head !== afterHead.stdout) {
		const committed = git(dir, ["diff", "--name-only", "-z", before.head, afterHead.stdout, "--", ...PROJECT_PATHS]);
		if (committed.ok && committed.stdout) {
			for (const file of splitNul(committed.stdout)) changed.add(file);
		}
	}
	for (const file of listChangedFiles(dir)) {
		if (!before.files.has(file)) changed.add(file);
	}
	return [...changed].sort((a, b) => a.localeCompare(b));
}
