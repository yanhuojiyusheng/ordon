/**
 * Regression guard for the `steward-git-hash-*` temp directory created by `hashGitOutputInto`
 * (`src/workflow/worktree-fingerprint.ts`): it must carry the managed-temp ownership marker so a
 * crash/SIGKILL leftover is reclaimed by `sweepStaleTempDirs` after the idle window, while a
 * same-prefix directory without the marker is never deleted.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { DEFAULT_STALE_TMP_MS, MANAGED_TMP_MARKER, markManagedTempDir, sweepStaleTempDirs } from "../../src/project/tmp-cleanup.js";
import { computeWorktreeContentFingerprint } from "../../src/workflow/worktree-fingerprint.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "git-hash-repo-"));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

it("sweepStaleTempDirs reclaims a marked steward-git-hash-* crash leftover but never an unmarked same-prefix dir", () => {
	const base = mkdtempSync(join(tmpdir(), "git-hash-owner-suite-"));
	try {
		const now = Date.now();
		const oldSec = (now - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
		const touch = (target: string) => utimesSync(target, oldSec, oldSec);

		// Simulated crash residue: mkdtemp dir + git output + ownership marker, no process left to clean it.
		const marked = join(base, "steward-git-hash-abc123");
		mkdirSync(marked);
		writeFileSync(join(marked, "output"), "diff --git a/x b/x\n", "utf8");
		markManagedTempDir(marked);
		touch(join(marked, MANAGED_TMP_MARKER));
		touch(join(marked, "output"));
		touch(marked);

		// Same prefix but no marker: a foreign/user directory, never deleted.
		const unowned = join(base, "steward-git-hash-foreign");
		mkdirSync(unowned);
		writeFileSync(join(unowned, "output"), "keep me\n", "utf8");
		touch(join(unowned, "output"));
		touch(unowned);

		const fresh = join(base, "steward-git-hash-fresh");
		mkdirSync(fresh);
		writeFileSync(join(fresh, "output"), "in flight\n", "utf8");
		markManagedTempDir(fresh);

		const res = sweepStaleTempDirs({ baseDir: base, now, maxAgeMs: DEFAULT_STALE_TMP_MS, maxDurationMs: 5_000 });
		expect(res.removed, `marked crash leftover must be reclaimed: ${JSON.stringify(res)}`).toContain(marked);
		expect(existsSync(marked)).toBe(false);
		expect(existsSync(unowned), "unmarked same-prefix directory must never be swept").toBe(true);
		expect(existsSync(fresh), "fresh marked directory inside the idle window must be kept").toBe(true);
		expect(res.skippedUnowned).toBe(1);
		expect(res.skippedActive).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

it("computeWorktreeContentFingerprint stamps its steward-git-hash-* temp dir with the ownership marker and leaves no residue", () => {
	const repo = initRepo();
	const isolatedTmp = mkdtempSync(join(tmpdir(), "git-hash-tmpdir-"));
	const prevTmpdir = process.env.TMPDIR;
	try {
		process.env.TMPDIR = isolatedTmp;
		const fingerprint = computeWorktreeContentFingerprint(repo);
		expect(fingerprint, "fingerprint must be computed").toMatch(/^[0-9a-f]{64}$/);
		expect(readdirSync(isolatedTmp), "normal completion must remove its temp directory").toEqual([]);

		// Static guard: the ownership marker must be stamped right after mkdtempSync, otherwise a killed
		// process leaves an unmarked directory that sweepStaleTempDirs deliberately refuses to reclaim.
		const source = readFileSync(fileURLToPath(new URL("../../src/workflow/worktree-fingerprint.ts", import.meta.url)), "utf8");
		const createIdx = source.indexOf('mkdtempSync(join(tmpdir(), "steward-git-hash-"))');
		const markIdx = source.indexOf("markManagedTempDir(tempDir)");
		expect(createIdx, "steward-git-hash-* temp dir creation must stay present").toBeGreaterThanOrEqual(0);
		expect(markIdx, "the temp dir must be marked via markManagedTempDir(tempDir)").toBeGreaterThan(createIdx);
	} finally {
		if (prevTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmpdir;
		rmSync(repo, { recursive: true, force: true });
		rmSync(isolatedTmp, { recursive: true, force: true });
	}
});
