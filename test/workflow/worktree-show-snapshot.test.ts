import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, snapshotOf } from "./_worktree-fixture.ts";

it("worktree snapshot: reports a file that was already dirty before the task and edited again during the task", () => {
	const dir = freshRepo("snap-dirty-edit");
	try {
		writeFileSync(join(dir, "README.md"), "dirty before task\n");
		const before = snapshotOf(dir);
		writeFileSync(join(dir, "README.md"), "edited during task\n");
		const delta = wt.diffWorkingTreeSnapshot(dir, before);
		expect(
			delta.includes("README.md"),
			`further edits to an already-dirty file must be reported: ${JSON.stringify(delta)}`,
		).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree snapshot: reports a pre-existing untracked file edited during the task but not an untouched dirty one", () => {
	const dir = freshRepo("snap-untracked-edit");
	try {
		writeFileSync(join(dir, "notes.txt"), "draft\n");
		writeFileSync(join(dir, "untouched.txt"), "keep\n");
		const before = snapshotOf(dir);
		writeFileSync(join(dir, "notes.txt"), "draft edited during task\n");
		const delta = wt.diffWorkingTreeSnapshot(dir, before);
		expect(delta.includes("notes.txt"), `the edited untracked file must be reported: ${JSON.stringify(delta)}`).toBeTruthy();
		expect(
			!delta.includes("untouched.txt"),
			`the untouched untracked file must not be reported: ${JSON.stringify(delta)}`,
		).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree snapshot: reports a pre-existing dirty file whose status changed without a content change", () => {
	const dir = freshRepo("snap-status-change");
	try {
		writeFileSync(join(dir, "README.md"), "dirty before task\n");
		const before = snapshotOf(dir);
		wt.git(dir, ["add", "README.md"], false);
		const delta = wt.diffWorkingTreeSnapshot(dir, before);
		expect(
			delta.includes("README.md"),
			`staging an already-dirty file must be reported as a status change: ${JSON.stringify(delta)}`,
		).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree snapshot: preserves reporting newly added files, commits, and untouched-clean baselines", () => {
	const dir = freshRepo("snap-commit-new");
	try {
		const before = snapshotOf(dir);
		expect(wt.diffWorkingTreeSnapshot(dir, before).length, "no task edits means no changed files").toBe(0);
		writeFileSync(join(dir, "added.ts"), "export const added = 1;\n");
		const afterAdd = wt.diffWorkingTreeSnapshot(dir, before);
		expect(afterAdd.includes("added.ts"), `a newly added file must be reported: ${JSON.stringify(afterAdd)}`).toBeTruthy();

		// Commit a change to a previously dirty file during the task: the commit path must still report it.
		writeFileSync(join(dir, "README.md"), "dirty before commit\n");
		const beforeCommit = snapshotOf(dir);
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-qm", "task commit"], false);
		const committed = wt.diffWorkingTreeSnapshot(dir, beforeCommit);
		expect(committed.includes("README.md"), `a file committed during the task must be reported: ${JSON.stringify(committed)}`).toBeTruthy();
		expect(committed.includes("added.ts"), `the newly committed file must also be reported: ${JSON.stringify(committed)}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
