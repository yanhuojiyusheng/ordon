import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	findWriteScopeViolationPath,
	isManagerRootRepoWritePath,
	isReadOnlyTaskAllowedWritePath,
	isWorktreeOutOfBoundsWritePath,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	}
});

function createFixture() {
	const base = mkdtempSync(join(tmpdir(), "steward-root-allowlist-"));
	cleanupDirs.push(base);
	const repo = join(base, "repo");
	const worktree = join(repo, ".pi", "steward", "teams", "default", "members", "w", "worktrees", "t-root-allow");
	mkdirSync(join(repo, "src", "x"), { recursive: true });
	mkdirSync(join(repo, ".pi", "steward", "tmp"), { recursive: true });
	mkdirSync(join(repo, ".pi", "steward", "patches"), { recursive: true });
	mkdirSync(worktree, { recursive: true });
	return { repo, worktree };
}

describe("worktree-guard: steward tmp/patches allowlist is anchored to the repo root", () => {
	it("keeps legitimate root/team tmp and patches paths allowed", () => {
		const { repo, worktree } = createFixture();
		const allowed = [
			join(repo, ".pi/steward/tmp/note.md"),
			join(repo, ".pi/steward/teams/fix/tmp/note.md"),
			join(repo, ".pi/steward/patches/fix.patch"),
			join(repo, ".pi/steward/teams/fix/patches/fix.patch"),
			join(repo, ".steward/tmp/note.md"),
			join(repo, ".steward/patches/fix.patch"),
		];
		for (const path of allowed) {
			expect(isWorktreeOutOfBoundsWritePath(path, worktree, true, repo), `out-of-bounds should allow ${path}`).toBe(false);
			expect(isManagerRootRepoWritePath(path, repo, repo), `manager guard should allow ${path}`).toBe(false);
		}
		// Existing monorepo sub-package contract: manager guard still accepts the sub-package's own state directory.
		expect(isManagerRootRepoWritePath(join(repo, "pkg/.pi/steward/tmp/run.log"), repo, repo)).toBe(false);
		expect(isReadOnlyTaskAllowedWritePath(join(repo, ".pi/steward/tmp/note.md"), repo, repo)).toBe(true);
		expect(isReadOnlyTaskAllowedWritePath(join(repo, ".pi/steward/teams/fix/tmp/note.md"), repo, repo)).toBe(true);
		expect(findWriteScopeViolationPath(join(worktree, ".pi/steward/tmp/note.md"), worktree, ["README.md"], repo)).toBeUndefined();
	});

	it("rejects nested source-tree look-alikes for temp and patch archives", () => {
		const { repo, worktree } = createFixture();
		const fakePaths = [
			join(repo, "src/x/.pi/steward/tmp/note.md"),
			join(repo, "src/x/.pi/steward/teams/fix/tmp/note.md"),
			join(repo, "src/x/.pi/steward/patches/fix.patch"),
			join(repo, "src/x/.steward/tmp/note.md"),
		];
		for (const path of fakePaths) {
			expect(isWorktreeOutOfBoundsWritePath(path, worktree, true, repo), `out-of-bounds must reject ${path}`).toBe(true);
			expect(isReadOnlyTaskAllowedWritePath(path, repo, repo), `readonly guard must reject ${path}`).toBe(false);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path } }, worktree, { isolated: true, repoRoot: repo, role: "worker" }),
				`isolated write must block ${path}`,
			).toEqual({ block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON });
		}
		expect(findWriteScopeViolationPath("src/x/.pi/steward/tmp/note.md", repo, ["README.md"], repo)).toBe(
			"src/x/.pi/steward/tmp/note.md",
		);
		expect(findWriteScopeViolationPath(join(worktree, "src/x/.pi/steward/tmp/note.md"), worktree, ["README.md"], repo)).toBe(
			"src/x/.pi/steward/tmp/note.md",
		);
	});
});
