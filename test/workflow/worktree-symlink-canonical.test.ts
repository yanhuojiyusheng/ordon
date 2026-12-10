import { expect, it } from "vitest";
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/** 软链入口放在独立的临时父目录里，避免与其它并行用例/历史残留撞名。 */
function symlinkAlias(target: string): string {
	const parent = trackTempDir(mkdtempSync(join(tmpdir(), "steward-wt-alias-")));
	const alias = join(parent, "worktree-alias");
	symlinkSync(target, alias);
	return alias;
}

/**
 * `removeWorktree` / `inspectWorktreeValidity` 里的 `repoRoot(record.path) !== record.path` 必须归一化后比较。
 *
 * 真实触发场景：记录路径里带软链接成分（macOS 的 `/var` → `/private/var`、容器里挂载别名、
 * 用户把工作区指到软链入口）。此时 `git rev-parse --show-toplevel` 返回的是 realpath，
 * 与记录里的软链写法**字符串**不相等，但二者指向同一个 checkout：
 * - `removeWorktree` 误报「实际分支与记录不符」而拒删（隔离目录永久残留，分支也删不掉）；
 * - `inspectWorktreeValidity` 误判为「目录分支与记录不符」⇒ 恒 `valid: true`，永远不被清理。
 *
 * 用例把 `record.path` 换成指向同一目录的软链接来复现，并保留「真的换了目录/分支必须仍被拒」的反向断言，
 * 避免归一化把 guard 削成空转。
 */
it("worktree：record.path 为软链入口时 inspectWorktreeValidity 仍能正常判定脏/干净", async () => {
	const repo = freshRepo("wt-symlink-inspect");
	const record = wt.createWorktree({ root: repo, taskId: "t-symlink-inspect" });
	const alias = symlinkAlias(record.path);
	const aliased = { ...record, path: alias } as WorktreeRecord;
	// 归一化前 `repoRoot(alias) !== alias`（realpath vs 软链写法）会直接判「不符」并恒保留。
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
