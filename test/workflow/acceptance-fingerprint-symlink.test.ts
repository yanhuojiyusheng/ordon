import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { trackTempDir } from "../helpers/fixture.js";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "tracked.txt"), "tracked\n", "utf8");
	writeFileSync(join(dir, "a.txt"), "a\n", "utf8");
	writeFileSync(join(dir, "b.txt"), "b\n", "utf8");
	gitIn(dir, "add", "tracked.txt");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

it("worktree fingerprint changes when an untracked symlink target changes", () => {
	const dir = freshGitRepo("wt-fp-symlink-target");
	const link = join(dir, "link");
	symlinkSync("a.txt", link);

	const initial = computeWorktreeContentFingerprint(dir);
	expect(initial, "fingerprint must be defined for a worktree with an untracked symlink").toBeTruthy();

	rmSync(link);
	symlinkSync("b.txt", link);
	const retargeted = computeWorktreeContentFingerprint(dir);
	expect(retargeted, "changing an untracked symlink target must change the fingerprint").not.toBe(initial);
});

it("worktree fingerprint stays stable when an untracked symlink keeps the same target", () => {
	const dir = freshGitRepo("wt-fp-symlink-stable");
	const link = join(dir, "link");
	symlinkSync("a.txt", link);

	const initial = computeWorktreeContentFingerprint(dir);
	rmSync(link);
	symlinkSync("a.txt", link);
	const recreated = computeWorktreeContentFingerprint(dir);
	expect(recreated, "recreating the symlink with the same target must keep the fingerprint stable").toBe(initial);
});

it("worktree fingerprint still changes for normal untracked files", () => {
	const dir = freshGitRepo("wt-fp-untracked-file");
	const file = join(dir, "plain.txt");
	writeFileSync(file, "AAAA", "utf8");

	const initial = computeWorktreeContentFingerprint(dir);
	writeFileSync(file, "BBBB", "utf8");
	const edited = computeWorktreeContentFingerprint(dir);
	expect(edited, "same-size content change in an untracked regular file must change the fingerprint").not.toBe(initial);
});

it("worktree fingerprint handles broken untracked symlinks without crashing", () => {
	const dir = freshGitRepo("wt-fp-symlink-broken");
	const link = join(dir, "broken");
	symlinkSync("missing-a.txt", link);

	const initial = computeWorktreeContentFingerprint(dir);
	expect(initial, "fingerprint must be defined for a worktree with a broken symlink").toBeTruthy();

	rmSync(link);
	symlinkSync("missing-b.txt", link);
	const retargeted = computeWorktreeContentFingerprint(dir);
	expect(retargeted, "changing a broken symlink target must change the fingerprint").not.toBe(initial);
});
