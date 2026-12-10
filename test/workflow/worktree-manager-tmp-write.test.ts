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

it("manager not checked into the department worktree: writing .pi/steward/tmp/** and teams/<team>/tmp/** is allowed", () => {
	const repo = freshRepo("wt-mgr-tmp-allow");
	try {
		for (const path of allowedPaths(repo)) {
			expect(isManagerRootRepoWritePath(path, repo), `tmp artifacts should be allowed: ${path}`).toBe(false);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path } }, repo, { isolated: false, role: "manager" }),
				`checkWorktreeToolCall must not block tmp artifacts: ${path}`,
			).toBe(undefined);
		}
		// Allowed likewise when the dir does not exist yet (canonicalisation must handle missing multi-level parents).
		mkdirSync(join(repo, ".pi/steward/tmp"), { recursive: true });
		writeFileSync(join(repo, ".pi/steward/tmp/run.log"), "log\n");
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

it("manager not checked into the department worktree: writing source, state ledgers or a sibling worktree is still hard-blocked", () => {
	const repo = freshRepo("wt-mgr-tmp-block");
	try {
		mkdirSync(join(repo, ".pi/steward/tmp"), { recursive: true });
		mkdirSync(join(repo, ".pi/steward/patches"), { recursive: true });
		for (const path of blockedPaths(repo)) {
			expect(isManagerRootRepoWritePath(path, repo), `must be hard-blocked: ${path}`).toBe(true);
			const blocked = checkWorktreeToolCall({ toolName: "write", input: { path } }, repo, {
				isolated: false,
				role: "manager",
			});
			expect(blocked?.block, `checkWorktreeToolCall must block: ${path}`).toBe(true);
			expect(blocked?.reason, "it should reuse the manager root-repo write block reason").toBe(MANAGER_ROOT_WRITE_BLOCK_REASON);
		}
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

it("manager not checked into the department worktree: an explicit repoRoot and starting from a sub-package allow tmp the same way", () => {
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
			"under a sub-package start, both teams/<team>/tmp and tmp should be allowed",
		).toBe(undefined);
		expect(
			isManagerRootRepoWritePath(join(repo, "pkg/.pi/steward/teams/fix/tmp/note.md"), join(repo, "pkg/src"), repo),
			"under a sub-package start, teams/<team>/tmp should be allowed",
		).toBe(false);
		expect(
			isManagerRootRepoWritePath(join(repo, "src/index.ts"), join(repo, "pkg/src"), repo),
			"under a sub-package start, source must still be hard-blocked",
		).toBe(true);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
