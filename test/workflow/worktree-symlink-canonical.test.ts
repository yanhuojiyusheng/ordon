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
it("worktree：record.path 为软链入口时 inspectWorktreeValidity 仍能正常判定脏/干净", async () => {
	const repo = freshRepo("wt-symlink-inspect");
	const record = wt.createWorktree({ root: repo, taskId: "t-symlink-inspect" });
	const alias = symlinkAlias(record.path);
	const aliased = { ...record, path: alias } as WorktreeRecord;
	// Before normalisation `repoRoot(alias) !== alias` (realpath vs symlink spelling) would judge "mismatch" and always keep it.
	expect(wt.repoRoot(alias), "软链入口的 toplevel 是 realpath").toBe(record.path);

	expect(wt.inspectWorktreeValidity(aliased).reason, "干净空 worktree 必须被识别为无残留").not.toMatch(/不符/);
	expect(wt.inspectWorktreeValidity(aliased).valid, "干净空的隔离目录应判无效（可清理）").toBe(false);

	writeFileSync(join(aliased.path, "README.md"), "隔离里改完\n");
	const dirty = wt.inspectWorktreeValidity(aliased);
	expect(dirty.reason, "脏 worktree 的原因应是真实脏状态，而不是路径不符").toBe("there are uncommitted changes");
	expect(dirty.valid, "有未提交改动的软链入口 worktree 必须判有效").toBe(true);
	expect(dirty.exists).toBe(true);
});

it("worktree：record.path 为软链入口时 removeWorktree 正常删除而不误报分支不符", async () => {
	const repo = freshRepo("wt-symlink-remove");
	const record = wt.createWorktree({ root: repo, taskId: "t-symlink-remove" });
	const alias = symlinkAlias(record.path);
	const aliased = { ...record, path: alias } as WorktreeRecord;

	const receipt = wt.removeWorktree(aliased);
	expect(receipt.ok, `软链入口的 worktree 应能正常删除：${receipt.reason ?? ""}`).toBe(true);
	expect(existsSync(record.path), "隔离目录必须被真正删除").toBe(false);
	expect(
		wt.loadWorktrees(repo).map((entry) => entry.path),
		"任务索引必须一并清掉（否则同名 rebuild 会撞登记冲突）",
	).not.toContain(record.path);
	expect(
		wt.git(repo, ["branch", "--list", record.branch ?? ""]).stdout.trim(),
		"隔离分支必须一并删除",
).toBe("");
});

it("worktree：归一化不削弱 guard——仓库/分支确实不符时仍拒绝清理", async () => {
	const repo = freshRepo("wt-symlink-guard");
	const first = wt.createWorktree({ root: repo, taskId: "t-symlink-guard-a" });
	const second = { ...wt.createWorktree({ root: repo, taskId: "t-symlink-guard-b" }), branch: first.branch };

	expect(
		wt.removeWorktree(second).ok,
		"记录路径指向别的 checkout（真不符）必须仍拒绝删除",
	).toBe(false);
	expect(
		wt.inspectWorktreeValidity(second).reason,
		"真不符时仍走保守保留分支",
).toContain("does not match");
	expect(existsSync(second.path), "拒绝时不得动目录").toBe(true);
});
