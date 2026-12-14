/**
 * Path domain: a `members/<dir>` symlink pointing outside the team's `members` root must never redirect an isolated checkout
 * or its removal into that outside directory.
 *
 * The escape is real and destructive: `worktreePath` only compares `dirname` lexically, so `mkdirSync(dirname(path))` and
 * `git worktree add` write through the link, and `removeWorktree`'s `rmSync(record.path, …)` fallback deletes the outside
 * target. Both must refuse before any write and leave the victim directory untouched.
 */

import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { memberDirName, stewardPaths } from "../../src/project/paths.ts";
import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { freshRepo, trackTempDir } from "./_worktree-fixture.ts";

/** An outside victim directory plus a `members/<dir>` symlink that points at it. */
function escapingMemberDir(repo: string, name: string): { victim: string; link: string } {
	const victim = trackTempDir(mkdtempSync(join(tmpdir(), "steward-wt-victim-")));
	writeFileSync(join(victim, "keep.txt"), "must survive\n");
	const members = stewardPaths(repo).members;
	mkdirSync(members, { recursive: true });
	const link = join(members, memberDirName(name, 1));
	symlinkSync(victim, link);
	return { victim, link };
}

it("worktree: createWorktree refuses a member directory symlinked outside members/ and leaves the victim untouched", () => {
	const repo = freshRepo("wt-member-escape-create");
	const { victim, link } = escapingMemberDir(repo, "fixsym");

	expect(
		() => wt.createWorktree({ root: repo, taskId: "t-escape-create", owner: "fixsym" }),
		"an isolated checkout must not be created through an outside member-dir symlink",
	).toThrow();

	expect(existsSync(join(victim, "worktrees")), "no worktree directory may be created in the outside target").toBe(false);
	expect(existsSync(join(victim, "keep.txt")), "the victim directory content must be untouched").toBe(true);
	expect(wt.git(repo, ["branch", "--list", "steward/t-escape-create"]).stdout.trim(), "no branch may be left behind").toBe("");
	expect(existsSync(link), "the symlink still exists").toBe(true);
});

it("worktree: removeWorktree refuses a recorded member path behind an outside symlink and deletes nothing outside", () => {
	const repo = freshRepo("wt-member-escape-remove");
	const { victim } = escapingMemberDir(repo, "fixsym");
	const seeded = wt.createWorktree({ root: repo, taskId: "t-escape-remove" });
	const victimPath = join(victim, "worktrees", "t-escape-remove");
	mkdirSync(victimPath, { recursive: true });
	writeFileSync(join(victimPath, "inside.txt"), "outside scene\n");
	const record: WorktreeRecord = {
		...seeded,
		path: join(stewardPaths(repo).members, memberDirName("fixsym", 1), "worktrees", "t-escape-remove"),
		owner: "fixsym",
	};

	const receipt = wt.removeWorktree(record, { force: true });
	expect(receipt.ok, `removal through an outside member-dir symlink must be refused: ${receipt.reason ?? ""}`).toBe(false);
	expect(existsSync(join(victimPath, "inside.txt")), "the outside directory content must be untouched").toBe(true);
	expect(existsSync(join(victim, "keep.txt")), "the outside target itself must be untouched").toBe(true);
});

it("worktree: the worktree index rebuild does not resurrect a path behind an outside member-dir symlink", () => {
	const repo = freshRepo("wt-member-escape-index");
	const { victim } = escapingMemberDir(repo, "fixsym");
	const state = stewardPaths(repo).root;
	const index = join(state, "worktree-index");
	mkdirSync(index, { recursive: true });
	const outside = join(victim, "worktrees", "t-escape-index");
	mkdirSync(outside, { recursive: true });
	// The record's stored path resolves inside the state lexically but through the escaping member-dir symlink in reality.
	writeFileSync(
		join(index, "t-escape-index.json"),
		JSON.stringify({
			taskId: "t-escape-index",
			path: join(stewardPaths(repo).members, memberDirName("fixsym", 1), "worktrees", "t-escape-index"),
			base: "main",
			baseCommit: wt.git(repo, ["rev-parse", "HEAD"]).stdout.trim(),
			createdAt: 1,
			owner: "fixsym",
			ownerGeneration: 1,
			branch: "steward/t-escape-index",
		}),
		"utf8",
	);

	const paths = wt.loadWorktrees(repo).map((entry) => entry.path);
	expect(
		paths.some((path) => path.startsWith(victim)),
		"the rebuilt index must not adopt the outside target as an isolated scene (delete/prune would follow it)",
	).toBe(false);
});
