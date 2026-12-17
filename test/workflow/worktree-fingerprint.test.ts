import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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
	gitIn(dir, "add", "tracked.txt");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

it("worktree fingerprint detects same-size content changes in untracked paths with trailing spaces and special characters", () => {
	const dir = freshGitRepo("wt-fp-special-paths");
	const trailingSpace = join(dir, "trailing-space ");
	const newlineName = join(dir, "line\nbreak.txt");
	writeFileSync(trailingSpace, "aaaa", "utf8");
	writeFileSync(newlineName, "bbbb", "utf8");

	const initial = computeWorktreeContentFingerprint(dir);
	expect(initial, "fingerprint must be defined for a clean git worktree").toBeTruthy();

	writeFileSync(trailingSpace, "ZZZZ", "utf8");
	const afterTrailingSpaceEdit = computeWorktreeContentFingerprint(dir);
	expect(afterTrailingSpaceEdit, "same-size content change in a trailing-space untracked path must change the fingerprint").not.toBe(
		initial,
	);

	writeFileSync(newlineName, "YYYY", "utf8");
	const afterNewlineNameEdit = computeWorktreeContentFingerprint(dir);
	expect(afterNewlineNameEdit, "same-size content change in a newline-named untracked path must change the fingerprint").not.toBe(
		afterTrailingSpaceEdit,
	);
});

it("worktree fingerprint hashes untracked files beyond the former shared 1 MiB budget", () => {
	const dir = freshGitRepo("wt-fp-untracked-budget");
	const largePath = join(dir, "a-large.bin");
	const laterPath = join(dir, "b-later.txt");
	const largeSize = 1024 * 1024 + 2048;
	writeFileSync(largePath, Buffer.alloc(largeSize, 0x61));
	writeFileSync(laterPath, "AAAA", "utf8");

	const initial = computeWorktreeContentFingerprint(dir);
	expect(initial, "fingerprint must be defined").toBeTruthy();

	// Same-size content change in the second sorted untracked file (previously only name+size were hashed).
	writeFileSync(laterPath, "BBBB", "utf8");
	const afterSecondFileEdit = computeWorktreeContentFingerprint(dir);
	expect(afterSecondFileEdit, "a later untracked file beyond the old shared budget must still contribute its content").not.toBe(
		initial,
	);

	// Same-size change past the first 1 MiB of a large untracked file must also change the fingerprint.
	const mutatedLarge = Buffer.alloc(largeSize, 0x61);
	mutatedLarge[largeSize - 1] = 0x62;
	writeFileSync(largePath, mutatedLarge);
	const afterLargeEdit = computeWorktreeContentFingerprint(dir);
	expect(afterLargeEdit, "content changes past the first 1 MiB of a large untracked file must change the fingerprint").not.toBe(
		afterSecondFileEdit,
	);
});
