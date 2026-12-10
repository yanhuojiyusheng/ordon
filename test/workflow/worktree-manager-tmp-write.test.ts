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
 * A `manager` that has not switched into the department worktree may only write `.pi/steward/(patches|tmp)/**` inside the git repo root.
 *
 * The old `isManagerRootRepoWritePath` allowed only `patches` and missed `tmp`, while `isWorktreeOutOfBoundsWritePath` and
 * `isReadOnlyTaskAllowedWritePath` in the same file both allowed `tmp` -- three sibling verdicts disagreed, so even
 * "write temp logs/drafts into `.pi/steward/tmp/`", which the prompt explicitly allows, was blocked for managers.
 */
const allowedPaths = (root: string) => [
	join(root, ".pi/steward/tmp/run.log"),
	join(root, ".pi/steward/tmp/nested/deep/notes.md"),
	join(root, ".pi/steward/teams/fix/tmp/report.md"),
	join(root, ".pi/steward/patches/fix.patch"),
	// Sub-directory (sub-package) startup scene: the state dir follows the sub-package.
	join(root, "pkg/.pi/steward/tmp/run.log"),
	join(root, "pkg/.pi/steward/teams/fix/tmp/note.md"),
];

const blockedPaths = (root: string) => [
	join(root, "README.md"),
	join(root, "src/index.ts"),
	join(root, "pkg/src/deep/file.ts"),
	// The state ledger and team gate files are not temp artifacts, so they must still be blocked.
	join(root, ".pi/steward/teams/fix/tasks.json"),
	join(root, ".pi/steward/teams/fix/board.md"),
	join(root, ".pi/steward/active-team"),
	// A sibling task worktree must not be rewritten through the root path either.
	join(root, ".pi/steward/teams/fix/worktrees/t-other/src/index.ts"),
	// Only tmp / patches themselves are allowed; sibling dirs sharing that prefix do not count.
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
		// Allowed likewise when the dir does not exist yet (canonicalisation must handle missing multi-level parents).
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
		// Start from the sub-package dir: cwd is inside the sub-package and the repo root comes in as repoRoot.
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
