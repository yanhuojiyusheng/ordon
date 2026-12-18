/** Regression cover: temp-dir own-lock detection must scan current per-team locks and legacy flat locks. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect } from "vitest";
import { acquireProjectLock, WORKTREE_LOCK_REGISTRY_FILE } from "../../src/project/lock.js";
import { projectTmpDir } from "../../src/project/paths.js";
import { sweepProjectTmpDir } from "../../src/project/tmp-cleanup.js";
import { spawnProbe, type Probe } from "../helpers/child-probe.ts";

const HOUR = 60 * 60 * 1000;
const NOW = 2_000_000_000_000;
const HOLD_PROBE = fileURLToPath(new URL("./_tmp-cleanup-probes/hold-project-lock.probe.ts", import.meta.url));

/** Stamp `target` and every descendant to `ageMs` before NOW. */
function ageTree(target: string, ageMs: number): void {
	const oldSec = (NOW - ageMs) / 1000;
	const walk = (current: string): void => {
		utimesSync(current, oldSec, oldSec);
		if (!lstatSync(current).isDirectory()) return;
		for (const name of readdirSync(current)) walk(join(current, name));
	};
	walk(target);
}

/** Hold one lock from a real child process until teardown (POSIX fcntl locks are per-process). */
async function holdLockInChild(lockPath: string): Promise<Probe> {
	const readyFile = `${lockPath}.ready`;
	const probe = spawnProbe(HOLD_PROBE, { args: [lockPath, readyFile] });
	const deadline = Date.now() + 10_000;
	while (!existsSync(readyFile)) {
		if (Date.now() > deadline) throw new Error(`hold-project-lock.probe did not acquire ${lockPath} in time`);
		await new Promise((settle) => setTimeout(settle, 20));
	}
	return probe;
}

function stopProbes(probes: readonly Probe[]): void {
	for (const probe of probes) probe.child.kill("SIGTERM");
}

it("project tmp sweep keeps an expired directory whose current per-team lock (.pi/steward-locks/teams/<team>/*.sqlite) is held", async () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-nested-own-lock-"));
	const tmpDir = projectTmpDir(root);
	const entry = join(tmpDir, "steward-nested-locked");
	const teamDir = join(entry, ".pi", "steward-locks", "teams", "alpha");
	mkdirSync(teamDir, { recursive: true });
	writeFileSync(join(entry, "artifact.log"), "payload", "utf8");
	const probes: Probe[] = [];

	try {
		const lockPath = join(teamDir, "worktree-nested-task.sqlite");
		probes.push(await holdLockInChild(lockPath));
		ageTree(entry, 30 * HOUR);
		ageTree(tmpDir, 30 * HOUR);

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(existsSync(entry), `a directory holding its own live per-team lock must be kept: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(existsSync(lockPath), "the live lock file must not be deleted").toBeTruthy();
		expect(swept.removed, "nothing may be removed").toEqual([]);
		expect(swept.skippedLocked, `the self-locked directory must be counted into skippedLocked: ${JSON.stringify(swept)}`).toBe(1);
		expect(swept.skippedActive, `skippedLocked must not inflate skippedActive: ${JSON.stringify(swept)}`).toBe(0);
	} finally {
		stopProbes(probes);
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep still honors the legacy flat own lock directory (.pi/steward-locks/*.sqlite)", async () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-flat-own-lock-"));
	const tmpDir = projectTmpDir(root);
	const entry = join(tmpDir, "steward-flat-locked");
	const flatLocks = join(entry, ".pi", "steward-locks");
	mkdirSync(flatLocks, { recursive: true });
	writeFileSync(join(entry, "artifact.log"), "payload", "utf8");
	const probes: Probe[] = [];

	try {
		const lockPath = join(flatLocks, "state.sqlite");
		probes.push(await holdLockInChild(lockPath));
		ageTree(entry, 30 * HOUR);
		ageTree(tmpDir, 30 * HOUR);

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(existsSync(entry), `a legacy flat live lock must still protect its directory: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(swept.removed).toEqual([]);
		expect(swept.skippedLocked).toBe(1);
		expect(swept.skippedActive).toBe(0);
	} finally {
		stopProbes(probes);
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep deletes an expired directory whose nested lock file has no live holder", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-nested-dead-lock-"));
	const tmpDir = projectTmpDir(root);

	try {
		const entry = join(tmpDir, "steward-nested-unheld");
		const teamDir = join(entry, ".pi", "steward-locks", "teams", "default");
		mkdirSync(teamDir, { recursive: true });
		writeFileSync(join(entry, "artifact.log"), "payload", "utf8");
		writeFileSync(join(teamDir, "worktree-dead-task.sqlite"), "", "utf8");
		ageTree(entry, 30 * HOUR);
		ageTree(tmpDir, 30 * HOUR);

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(!existsSync(entry), `an unheld nested lock must not shield an expired directory: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(swept.removed).toEqual([entry]);
		expect(swept.skippedLocked).toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep excludes the resident worktree registry from own-lock detection in nested and flat layouts", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-resident-registry-"));
	const tmpDir = projectTmpDir(root);
	const releases: Array<() => void> = [];

	try {
		const nestedEntry = join(tmpDir, "steward-nested-registry");
		const nestedTeam = join(nestedEntry, ".pi", "steward-locks", "teams", "default");
		mkdirSync(nestedTeam, { recursive: true });
		writeFileSync(join(nestedEntry, "artifact.log"), "payload", "utf8");
		releases.push(acquireProjectLock(join(nestedTeam, WORKTREE_LOCK_REGISTRY_FILE), "exclusive"));

		const flatEntry = join(tmpDir, "steward-flat-registry");
		const flatLocks = join(flatEntry, ".pi", "steward-locks");
		mkdirSync(flatLocks, { recursive: true });
		writeFileSync(join(flatEntry, "artifact.log"), "payload", "utf8");
		releases.push(acquireProjectLock(join(flatLocks, WORKTREE_LOCK_REGISTRY_FILE), "exclusive"));

		ageTree(nestedEntry, 30 * HOUR);
		ageTree(flatEntry, 30 * HOUR);
		ageTree(tmpDir, 30 * HOUR);

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(!existsSync(nestedEntry), `a held nested resident registry must not shield an entry: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(flatEntry), `a held legacy flat resident registry must not shield an entry: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(swept.removed.length).toBe(2);
		expect(swept.skippedLocked, `no entry may be counted as locked: ${JSON.stringify(swept)}`).toBe(0);
	} finally {
		for (const release of releases) release();
		rmSync(root, { recursive: true, force: true });
	}
});
