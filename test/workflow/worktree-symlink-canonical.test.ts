import { expect, it } from "vitest";
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/** The symlink entry lives in its own temp parent dir so it cannot collide with parallel cases or historical leftovers. */
function symlinkAlias(target: string): string {
	const parent = trackTempDir(mkdtempSync(join(tmpdir(), "steward-wt-alias-")));
	const alias = join(parent, "worktree-alias");
	symlinkSync(target, alias);
	return alias;
}

/**
 * `repoRoot(record.path) !== record.path` in `removeWorktree` / `inspectWorktreeValidity` must compare normalised paths.
 *
 * The real trigger: the recorded path contains a symlink component (macOS `/var` -> `/private/var`, a mount alias in a container,
 * a user pointing the workspace at a symlink entry). Then `git rev-parse --show-toplevel` returns a realpath that is **string**-unequal
 * to the symlink spelling in the record, while both point at the same checkout:
 * - `removeWorktree` wrongly reports "the actual branch does not match the record" and refuses to delete (the isolated dir lingers forever and the branch cannot be deleted either);
 * - `inspectWorktreeValidity` wrongly judges "the dir branch does not match the record" => always `valid: true`, never cleaned up.
 *
 * The case reproduces this by pointing `record.path` at a symlink to the same dir, and keeps the reverse assertion
 * "really switching dir/branch must still be refused" so normalisation cannot hollow the guard out.
 */
it("worktree: when record.path is a symlink entry, inspectWorktreeValidity still judges dirty/clean correctly", async () => {
	const repo = freshRepo("wt-symlink-inspect");
	const record = wt.createWorktree({ root: repo, taskId: "t-symlink-inspect" });
	const alias = symlinkAlias(record.path);
	const aliased = { ...record, path: alias } as WorktreeRecord;
	// Before normalisation `repoRoot(alias) !== alias` (realpath vs symlink spelling) would judge "mismatch" and always keep it.
	expect(wt.repoRoot(alias), "the toplevel behind a symlink entry is the realpath").toBe(record.path);

	expect(wt.inspectWorktreeValidity(aliased).reason, "a clean empty worktree must be recognized as leftover-free").not.toMatch(/does not match/);
	expect(wt.inspectWorktreeValidity(aliased).valid, "a clean empty isolated directory should be judged invalid (collectable)").toBe(false);

	writeFileSync(join(aliased.path, "README.md"), "edited in isolation\n");
	const dirty = wt.inspectWorktreeValidity(aliased);
	expect(dirty.reason, "a dirty worktree should be dirty for the real reason, not a path mismatch").toBe("there are uncommitted changes");
	expect(dirty.valid, "a symlink-entry worktree with uncommitted changes must be judged valid").toBe(true);
	expect(dirty.exists).toBe(true);
});

it("worktree: when record.path is a symlink entry, removeWorktree deletes normally without a false branch-mismatch report", async () => {
	const repo = freshRepo("wt-symlink-remove");
	const record = wt.createWorktree({ root: repo, taskId: "t-symlink-remove" });
	const alias = symlinkAlias(record.path);
	const aliased = { ...record, path: alias } as WorktreeRecord;

	const receipt = wt.removeWorktree(aliased);
	expect(receipt.ok, `the worktree behind a symlink entry should be removable: ${receipt.reason ?? ""}`).toBe(true);
	expect(existsSync(record.path), "the isolated directory must really be deleted").toBe(false);
	expect(
		wt.loadWorktrees(repo).map((entry) => entry.path),
		"the task index must be cleared too (otherwise a same-name rebuild hits a registry conflict)",
	).not.toContain(record.path);
	expect(
		wt.git(repo, ["branch", "--list", record.branch ?? ""]).stdout.trim(),
		"the isolated branch must be deleted as well",
).toBe("");
});

it("worktree: normalization does not weaken the guard - a genuinely mismatched repo/branch is still refused for cleanup", async () => {
	const repo = freshRepo("wt-symlink-guard");
	const first = wt.createWorktree({ root: repo, taskId: "t-symlink-guard-a" });
	const second = { ...wt.createWorktree({ root: repo, taskId: "t-symlink-guard-b" }), branch: first.branch };

	expect(
		wt.removeWorktree(second).ok,
		"a record path pointing at another checkout (a real mismatch) must still be refused for deletion",
	).toBe(false);
	expect(
		wt.inspectWorktreeValidity(second).reason,
		"a real mismatch keeps the conservative branch",
).toContain("does not match");
	expect(existsSync(second.path), "a refusal must not touch the directory").toBe(true);
});
