import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { findReusableVerificationPass } from "../../src/workflow/verification.js";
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

it("worktree fingerprint distinguishes binary modifications that share an abbreviated blob id prefix", () => {
	const dir = freshGitRepo("wt-fp-binary-blob-prefix");
	// Git abbreviates blob ids in the diff header according to `core.abbrev`; binary diffs carry no
	// content patch, so a short abbreviation is the only content signal unless full ids are hashed.
	gitIn(dir, "config", "core.abbrev", "4");
	const binaryPath = join(dir, "image.dat");
	writeFileSync(binaryPath, Buffer.from([0x00, 0x01, 0x02, 0x62, 0x61, 0x73, 0x65]));
	gitIn(dir, "add", "image.dat");
	gitIn(dir, "commit", "-m", "add binary");

	const blobPrefix = (content: Buffer): string =>
		createHash("sha1")
			.update(`blob ${content.length}\0`)
			.update(content)
			.digest("hex")
			.slice(0, 4);
	let first: Buffer | undefined;
	let second: Buffer | undefined;
	const seen = new Map<string, Buffer>();
	for (let i = 0; first === undefined; i++) {
		const candidate = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(`variant-${i}`)]);
		const prefix = blobPrefix(candidate);
		const previous = seen.get(prefix);
		if (previous) {
			first = previous;
			second = candidate;
			break;
		}
		seen.set(prefix, candidate);
	}
	expect(blobPrefix(first!), "fixture must share the 4-hex blob prefix").toBe(blobPrefix(second!));
	expect(first!.equals(second!), "fixture contents must differ").toBe(false);

	writeFileSync(binaryPath, first!);
	const fpFirst = computeWorktreeContentFingerprint(dir);
	expect(fpFirst, "binary modification must produce a defined fingerprint").toBeTruthy();
	writeFileSync(binaryPath, second!);
	const fpSecond = computeWorktreeContentFingerprint(dir);
	expect(fpSecond, "a second binary modification must not collapse to the same fingerprint").not.toBe(fpFirst);

	// The same holds for staged binary content (index vs HEAD).
	writeFileSync(binaryPath, first!);
	gitIn(dir, "add", "image.dat");
	const stagedFirst = computeWorktreeContentFingerprint(dir);
	writeFileSync(binaryPath, second!);
	gitIn(dir, "add", "image.dat");
	const stagedSecond = computeWorktreeContentFingerprint(dir);
	expect(stagedSecond, "different staged binary contents must not collapse to the same fingerprint").not.toBe(stagedFirst);
});

it("worktree fingerprint streams staged and unstaged tracked diffs larger than the execFileSync buffer and never reuses a stale PASS", () => {
	const dir = freshGitRepo("wt-fp-large-tracked-diff");
	const trackedPath = join(dir, "tracked.txt");
	const largeSize = 9 * 1024 * 1024;
	const largeA = Buffer.alloc(largeSize, 0x61);
	const largeB = Buffer.alloc(largeSize, 0x61);
	largeB[largeSize - 1] = 0x62;

	// Two different unstaged >8MB diffs with the same ` M` status line used to collapse to one fingerprint.
	writeFileSync(trackedPath, largeA);
	const unstagedA = computeWorktreeContentFingerprint(dir);
	expect(unstagedA, "a >8MB unstaged diff must produce a defined fingerprint").toBeTruthy();

	writeFileSync(trackedPath, largeB);
	const unstagedB = computeWorktreeContentFingerprint(dir);
	expect(unstagedB, "a second >8MB unstaged diff must produce a defined fingerprint").toBeTruthy();
	expect(unstagedB, "different >8MB unstaged diffs must not collapse to the same fingerprint").not.toBe(unstagedA);

	const stalePass = {
		command: "pnpm exec tsc --noEmit",
		normalizedCommand: "pnpm exec tsc --noEmit",
		relCwd: ".",
		fingerprint: unstagedA!,
		ok: true,
		exitCode: 0,
		durationMs: 10,
		source: "worker" as const,
		at: 1,
	};
	expect(
		findReusableVerificationPass([stalePass], "pnpm exec tsc --noEmit", unstagedB),
		"a PASS recorded for a different >8MB unstaged diff must not be reused",
	).toBeUndefined();

	// The same >8MB diffs only in the index must also be distinguished.
	gitIn(dir, "add", "tracked.txt");
	const stagedB = computeWorktreeContentFingerprint(dir);
	expect(stagedB, "a >8MB staged diff must produce a defined fingerprint").toBeTruthy();

	writeFileSync(trackedPath, largeA);
	gitIn(dir, "add", "tracked.txt");
	const stagedA = computeWorktreeContentFingerprint(dir);
	expect(stagedA, "a second >8MB staged diff must produce a defined fingerprint").toBeTruthy();
	expect(stagedA, "different >8MB staged diffs must not collapse to the same fingerprint").not.toBe(stagedB);
});
