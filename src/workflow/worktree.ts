import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * 并行写任务的 git worktree 隔离。
 *
 * 为什么要有它：多个成员同时跑在**同一个工作目录**里（`src/rack/AGENTS.md` 里那条
 * 「只读是约定，不是沙箱」的后果之二），两个写任务互相踩对方的半成品 diff，boss 收了一堆
 * 报告却分不清哪行是谁改的。给每个写任务一份独立的 checkout，各自提交，再按顺序合回当前分支。
 *
 * 三条硬约束（验收标准的一部分）：
 * 1. **不静默覆盖**：主目录有未提交改动时不动它，也不自动 stash —— 手工建（`allowDirty` 缺省）
 *    直接拒绝并说清原因；并行派活那条路径传 `allowDirty: true`（前一个写者可能已把主目录改脏，
 *    拒绝就等于把它塞回主目录抢同一批文件），worktree 从 HEAD 切出，脏改动既不带走也不碰；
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
	/** 主工作目录（被隔离的是它）。 */
	root: string;
	/** 隔离出来的那个 checkout。 */
	path: string;
	/** 隔离期间的临时分支名。 */
	branch: string;
	/** 从哪个分支切出去的；合并时也回到它。 */
	base: string;
	createdAt: number;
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
		return { ok: true, stdout: stdout.trim(), stderr: "" };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; message?: string };
		if (!allowFail) throw new Error(`git ${args.join(" ")} failed: ${(e.stderr ?? e.message ?? "").trim()}`);
		return { ok: false, stdout: (e.stdout ?? "").trim(), stderr: (e.stderr ?? e.message ?? "").trim() };
	}
}

/** 这个目录是不是 git 仓库的工作树根（子目录里跑也可以，返回 `--show-toplevel`）。 */
export function repoRoot(dir: string): string | undefined {
	const result = git(dir, ["rev-parse", "--show-toplevel"]);
	if (!result.ok || !result.stdout) return undefined;
	return result.stdout.split("\n")[0]?.trim() || undefined;
}

/** 当前分支名；detached HEAD 或缺仓库时 undefined（没有基线就没法合并回来）。 */
export function currentBranch(dir: string): string | undefined {
	const result = git(dir, ["symbolic-ref", "--short", "HEAD"]);
	if (!result.ok || !result.stdout) return undefined;
	return result.stdout.split("\n")[0]?.trim() || undefined;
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
	/** 是否已经有一个在途的写任务。 */
	hasWriter?: boolean;
}): { isolation: boolean; reason: string; repo?: string; branch?: string } {
	const repo = repoRoot(input.root);
	if (!repo) return { isolation: false, reason: "不是 git 仓库：写任务照旧在主目录跑（隔离有代价，非 git 仓库没有基线可合）" };
	const branch = currentBranch(repo);
	if (!branch) return { isolation: false, reason: "HEAD 处于 detached 状态：没有分支可合并回，写任务照旧在主目录跑" };
	if (!input.hasWriter) {
		return { isolation: false, reason: "当前只有一个写任务：直接在 main 目录跑，不必多开一份 checkout", repo, branch };
	}
	return { isolation: true, reason: `并行写任务：在临时 worktree 里隔离（基线分支 ${branch}）`, repo, branch };
}

/** 分支名与目录名里的任务 id：只留 `[A-Za-z0-9._-]`，防路径穿越。 */
function slug(taskId: string): string {
	const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, "-");
	return cleaned.replace(/^[-.]+/, "").slice(0, 64) || "task";
}

/** 任务 worktree 的存放位置：状态目录旁边，天然被 `.gitignore` 之外的路径排除在仓库外。 */
export function worktreePath(root: string, taskId: string): string {
	return join(root, ".pi", "steward", "worktrees", slug(taskId));
}

/** 隔离期的临时分支名。 */
export function worktreeBranch(taskId: string): string {
	return `steward/${slug(taskId)}`;
}

/**
 * 建一份隔离 checkout。
 *
 * 失败时把半成品收干净再抛：否则下次同名任务会撞上「分支已存在」，
 * 而 `git worktree add` 又只会在 worktree 目录里留一堆解释不清的文件。
 */
export function createWorktree(input: {
	root: string;
	taskId: string;
	/** 并行派活时放行「主目录已有改动」：第一个写者改脏了主目录，后来者仍然需要自己的 checkout。 */
	allowDirty?: boolean;
}): WorktreeRecord {
	const repo = repoRoot(input.root) ?? input.root;
	const base = currentBranch(repo);
	if (!base) throw new Error("detached HEAD：没有分支可作基线，无法隔离");
	if (!input.allowDirty && isDirty(repo)) {
		throw new Error("主目录有未提交的改动：先提交或收好再并行派活（steward 不会替你 stash 或覆盖）");
	}
	const path = worktreePath(repo, input.taskId);
	const branch = worktreeBranch(input.taskId);
	mkdirSync(join(repo, ".pi", "steward", "worktrees"), { recursive: true });
	const added = git(repo, ["worktree", "add", "-b", branch, path, base]);
	if (!added.ok) {
		// 先删掉可能已经建出来的目录/分支登记，免得下次卡在「已存在」。
		git(repo, ["worktree", "remove", "--force", path]);
		git(repo, ["branch", "-D", branch]);
		rmSync(path, { recursive: true, force: true });
		throw new Error(`建 worktree 失败：${added.stderr || added.stdout || "git worktree add 失败"}`);
	}
	return { taskId: input.taskId, root: repo, path, branch, base, createdAt: Date.now() };
}

/**
 * 隔离 checkout 里有没有真改动（成员只是读了一圈就不该留分支）。
 *
 * 只看 `status --porcelain`：它已经把「相对 HEAD 的改动 + 未跟踪文件」都算进去了。
 * （早先还额外比一次 `rev-list base..HEAD`：基线有新提交、成员却什么都没干时，
 * 那会把「别人提交的东西」当成自己的改动，于是凭空多出一个空合并。）
 */
export function hasChanges(record: WorktreeRecord): boolean {
	const status = git(record.path, ["status", "--porcelain"]);
	return status.ok && status.stdout.trim().length > 0;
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
export function mergeWorktree(record: WorktreeRecord): { ok: boolean; commit?: string; reason?: string; conflicting?: string[] } {
	if (!existsSync(record.path)) return { ok: false, reason: `worktree 不见了：${record.path}` };
	const status = git(record.path, ["status", "--porcelain"]);
	if (!status.ok) return { ok: false, reason: status.stderr || "读不到 worktree 状态" };
	if (status.stdout.trim()) {
		const added = git(record.path, ["add", "-A"]);
		if (!added.ok) return { ok: false, reason: `git add 失败：${added.stderr}` };
		const committed = git(record.path, ["commit", "-m", `steward: ${record.taskId}`]);
		if (!committed.ok) return { ok: false, reason: `提交失败：${committed.stderr || committed.stdout}` };
	}
	const head = git(record.root, ["rev-parse", record.base]);
	if (!head.ok) return { ok: false, reason: `基线分支 ${record.base} 不见了` };
	const merged = git(record.root, ["merge", "--no-ff", "-m", `steward: merge ${record.taskId}`, record.branch]);
	if (merged.ok) {
		const sha = git(record.root, ["rev-parse", "--short", "HEAD"]);
		return { ok: true, commit: sha.stdout || undefined };
	}
	// 冲突：留下现场，把冲突文件列出来给人看。
	const conflicts = git(record.root, ["diff", "--name-only", "--diff-filter=U"]);
	return {
		ok: false,
		reason: (merged.stderr || merged.stdout || "merge failed").trim(),
		conflicting: conflicts.stdout ? conflicts.stdout.split("\n").filter(Boolean) : [],
	};
}

/**
 * 拆掉一个 worktree（合并成功后调用）。
 *
 * `--force` 是因为成员可能在隔离目录里留了未跟踪文件（构建产物、日志）：
 * 它们属于这次的临时 checkout，不该挡着清理。
 */
export function removeWorktree(record: WorktreeRecord): { ok: boolean; reason?: string } {
	const removed = git(record.root, ["worktree", "remove", "--force", record.path]);
	if (!removed.ok && existsSync(record.path)) {
		// worktree 已被手工删掉之类：清登记，别让 `git worktree list` 一直挂着一个幽灵。
		git(record.root, ["worktree", "prune"]);
		if (existsSync(record.path)) return { ok: false, reason: removed.stderr || "worktree remove 失败" };
	}
	// 分支只在合并成功后才删除：冲突时它还是现场的一部分。
	const deleted = git(record.root, ["branch", "-D", record.branch]);
	if (!deleted.ok) return { ok: false, reason: deleted.stderr || "分支删除失败" };
	rmSync(record.path, { recursive: true, force: true });
	return { ok: true };
}

/** 便利函数：任务名 → worktree 目录（单测与 `/steward worktrees` 都用）。 */
export function worktreeName(path: string): string {
	return basename(path);
}

/**
 * 「这条任务改动了什么」：给 boss 验收看的缩略 diff。
 *
 * 用 `git diff <base>...HEAD` 加上工作区的未提交改动：成员可能没提交就结束了，
 * 验收时也应该能看到那部分（合并时会自动落成一次提交）。
 */
export function mergeStat(dir: string, base: string): { summary: string; diff: string } {
	const committed = git(dir, ["diff", "--stat", `${base}...HEAD`]);
	const working = git(dir, ["diff", "--stat"]);
	const lines = [committed.stdout, working.stdout].filter(Boolean).join("\n").trim();
	const stat = lines || "(没有改动)";
	const patch = git(dir, ["diff", `${base}...HEAD`]);
	return { summary: `改动：\n${stat}`, diff: patch.ok ? patch.stdout.slice(0, 4000) : "" };
}
