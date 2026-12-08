import { expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	checkWorktreeToolCall,
	isManagerRootRepoWritePath,
	MANAGER_ROOT_WRITE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/**
 * 未切入部门工作树的 `manager` 在 git 根仓内只能写 `.pi/steward/(patches|tmp)/**`。
 *
 * 旧版 `isManagerRootRepoWritePath` 只放行 `patches`，漏掉 `tmp`，而同一文件的
 * `isWorktreeOutOfBoundsWritePath` 与 `isReadOnlyTaskAllowedWritePath` 都已放行 `tmp` —— 三处兄弟判定不一致，
 * 结果 manager 连「临时日志/草稿写 `.pi/steward/tmp/`」这条提示词明确允许的事都被硬拦。
 */
const allowedPaths = (root: string) => [
	join(root, ".pi/steward/tmp/run.log"),
	join(root, ".pi/steward/tmp/nested/deep/notes.md"),
	join(root, ".pi/steward/teams/fix/tmp/report.md"),
	join(root, ".pi/steward/patches/fix.patch"),
	// 子目录（子包）启动场景：状态目录跟着子包走。
	join(root, "pkg/.pi/steward/tmp/run.log"),
	join(root, "pkg/.pi/steward/teams/fix/tmp/note.md"),
];

const blockedPaths = (root: string) => [
	join(root, "README.md"),
	join(root, "src/index.ts"),
	join(root, "pkg/src/deep/file.ts"),
	// 状态账本与团队门禁文件不是临时产物，仍须硬拦。
	join(root, ".pi/steward/teams/fix/tasks.json"),
	join(root, ".pi/steward/teams/fix/board.md"),
	join(root, ".pi/steward/active-team"),
	// 兄弟任务 worktree 也不能经根路径改写。
	join(root, ".pi/steward/teams/fix/worktrees/t-other/src/index.ts"),
	// 只放行 tmp / patches 本身，同名前缀的兄弟目录不算。
	join(root, ".pi/steward/tmpx/run.log"),
	join(root, ".pi/steward/patches-archive/old.patch"),
];

it("manager 未切入部门工作树：写 .pi/steward/tmp/** 与 teams/<team>/tmp/** 放行", () => {
	const repo = freshRepo("wt-mgr-tmp-allow");
	try {
		for (const path of allowedPaths(repo)) {
			expect(isManagerRootRepoWritePath(path, repo), `应放行临时产物：${path}`).toBe(false);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path } }, repo, { isolated: false, role: "manager" }),
				`checkWorktreeToolCall 不应拦临时产物：${path}`,
			).toBe(undefined);
		}
		// 目录尚未创建时同样放行（canonical 化要能处理缺失的多级父目录）。
		mkdirSync(join(repo, ".pi/steward/tmp"), { recursive: true });
		writeFileSync(join(repo, ".pi/steward/tmp/run.log"), "日志\n");
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: join(repo, ".pi/steward/tmp/run.log") } }, repo, {
				isolated: false,
				role: "manager",
			}),
		).toBe(undefined);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("manager 未切入部门工作树：写源码、状态账本或兄弟 worktree 仍被硬拦", () => {
	const repo = freshRepo("wt-mgr-tmp-block");
	try {
		mkdirSync(join(repo, ".pi/steward/tmp"), { recursive: true });
		mkdirSync(join(repo, ".pi/steward/patches"), { recursive: true });
		for (const path of blockedPaths(repo)) {
			expect(isManagerRootRepoWritePath(path, repo), `必须硬拦：${path}`).toBe(true);
			const blocked = checkWorktreeToolCall({ toolName: "write", input: { path } }, repo, {
				isolated: false,
				role: "manager",
			});
			expect(blocked?.block, `checkWorktreeToolCall 必须拦：${path}`).toBe(true);
			expect(blocked?.reason, "应复用 manager 根仓写拦截理由").toBe(MANAGER_ROOT_WRITE_BLOCK_REASON);
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("manager 未切入部门工作树：显式 repoRoot 与从子包启动时 tmp 放行语义一致", () => {
	const repo = freshRepo("wt-mgr-tmp-subpkg");
	try {
		mkdirSync(join(repo, "pkg/src"), { recursive: true });
		// 从子包目录启动：cwd 在子包里，仓库根由 repoRoot 传入。
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: join(repo, "pkg/.pi/steward/tmp/x.log") } }, join(repo, "pkg/src"), {
				isolated: false,
				role: "manager",
				repoRoot: repo,
			}),
			"子包启动下 teams/<team>/tmp 与 tmp 均应放行",
		).toBe(undefined);
		expect(
			isManagerRootRepoWritePath(join(repo, "pkg/.pi/steward/teams/fix/tmp/note.md"), join(repo, "pkg/src"), repo),
			"子包启动下 teams/<team>/tmp 应放行",
		).toBe(false);
		expect(
			isManagerRootRepoWritePath(join(repo, "src/index.ts"), join(repo, "pkg/src"), repo),
			"子包启动下源码仍须硬拦",
		).toBe(true);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
