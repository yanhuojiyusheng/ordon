/** Regression cover for the project-level `.pi/steward/tmp` sweep: TTL and size eviction must both honour live Steward locks. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect } from "vitest";
import { acquireProjectLock } from "../../src/project/lock.js";
import { projectTmpDir, stewardPaths } from "../../src/project/paths.js";
import { sweepProjectTmpDir } from "../../src/project/tmp-cleanup.js";
import { acquireWorktreeLock, removeHeldLockFile } from "../../src/workflow/worktree.js";
import { spawnProbe, type Probe } from "../helpers/child-probe.ts";

const HOUR = 60 * 60 * 1000;
const NOW = 2_000_000_000_000;
const HOLD_PROBE = fileURLToPath(new URL("./_tmp-cleanup-probes/hold-project-lock.probe.ts", import.meta.url));

/** Write `content` and stamp both the file and `dir` to `ageMs` before `NOW`. */
function ageFile(dir: string, name: string, content: string, ageMs: number): string {
	const target = join(dir, name);
	writeFileSync(target, content, "utf8");
	utimesSync(target, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
	utimesSync(dir, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
	return target;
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

it("project tmp TTL sweep keeps an expired entry named by a live per-resource lock, still deletes unrelated expired entries while resident global locks stay held, and keeps the counters separate", async () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-lock-ttl-"));
	const tmpDir = projectTmpDir(root);
	const locks = stewardPaths(root, "default").locks;
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(locks, { recursive: true });
	const probes: Probe[] = [];
	const releases: Array<() => void> = [];

	try {
		const lockedEntry = ageFile(tmpDir, "steward-t-old-locked.log", "x".repeat(300), 30 * HOUR);
		const plainOld = ageFile(tmpDir, "unrelated-old-2.log", "y".repeat(300), 40 * HOUR);
		const fresh = ageFile(tmpDir, "fresh-entry.log", "z", 10 * 60 * 1000);

		// A per-resource lock whose identity (`t-old-locked`) is embedded in the expired entry name above.
		probes.push(await holdLockInChild(join(locks, "worktree-t-old-locked.sqlite")));
		// Resident global locks are held too: they guard the whole team and must never shield an unrelated entry.
		releases.push(acquireProjectLock(join(locks, "state.sqlite"), "exclusive"));
		releases.push(acquireProjectLock(join(locks, "worktree-locks.sqlite"), "exclusive"));

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(existsSync(lockedEntry), `a TTL-expired entry with a live matching lock must be kept: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(plainOld), "an expired entry with no live lock must still be deleted").toBeTruthy();
		expect(existsSync(fresh), "an active entry inside the protection window must be kept").toBeTruthy();
		expect(swept.removed, "only the unlocked expired entry is removed").toEqual([plainOld]);
		expect(swept.skippedLocked, `the locked entry must be counted into skippedLocked: ${JSON.stringify(swept)}`).toBe(1);
		expect(swept.skippedActive, `skippedLocked must not inflate skippedActive: ${JSON.stringify(swept)}`).toBe(1);
	} finally {
		stopProbes(probes);
		for (const release of releases) release();
		rmSync(root, { recursive: true, force: true });
	}
});

it("resident metrics/session/notes locks never shield an unrelated expired tmp entry", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-resident-"));
	const tmpDir = projectTmpDir(root);
	const locks = stewardPaths(root, "default").locks;
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(locks, { recursive: true });
	const releases: Array<() => void> = [];

	try {
		// Every entry name below embeds the identity a prefix-parsed lock would report, so a per-resource reading would shield it.
		const sessionKey = createHash("sha256").update("session-under-test").digest("hex");
		const metricsEntry = ageFile(tmpDir, "steward-metrics-rollup.log", "m".repeat(200), 30 * HOUR);
		const sessionEntry = ageFile(tmpDir, `steward-${sessionKey}.log`, "s".repeat(200), 30 * HOUR);
		const notesEntry = ageFile(tmpDir, "steward-notes-alice.md-draft.log", "n".repeat(200), 30 * HOUR);

		releases.push(acquireProjectLock(join(locks, "metrics.sqlite"), "exclusive"));
		releases.push(acquireProjectLock(join(locks, `session-${sessionKey}.sqlite`), "exclusive"));
		releases.push(acquireProjectLock(join(locks, "notes-alice.md.sqlite"), "exclusive"));

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(!existsSync(metricsEntry), `a live team-wide metrics lock must never shield an entry: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(sessionEntry), `a live session lock keyed by a digest must never shield an entry: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(notesEntry), `a live notes lock must never shield an entry (notes files live under the team dir): ${JSON.stringify(swept)}`).toBeTruthy();
		expect(swept.removed.length, `all three expired entries are removed: ${JSON.stringify(swept)}`).toBe(3);
		expect(swept.skippedLocked, `no entry may be counted as locked: ${JSON.stringify(swept)}`).toBe(0);
	} finally {
		for (const release of releases) release();
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp size eviction keeps an entry protected by a live lock, evicts the unlocked older entry and reports skippedLocked once", async () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-lock-capacity-"));
	const tmpDir = projectTmpDir(root);
	const locks = stewardPaths(root, "default").locks;
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(locks, { recursive: true });
	const probes: Probe[] = [];

	try {
		// Both entries are far inside the TTL (48h), so only size eviction can act; the older unlocked one goes first.
		const lockedEntry = ageFile(tmpDir, "steward-alpha-2h.log", "a".repeat(900), 2 * HOUR);
		const unlockedOlder = ageFile(tmpDir, "plain-5h.log", "b".repeat(900), 5 * HOUR);
		probes.push(await holdLockInChild(join(locks, "worktree-alpha.sqlite")));

		const swept = sweepProjectTmpDir(tmpDir, {
			now: NOW,
			maxAgeMs: 48 * HOUR,
			maxBytes: 700,
			activeProtectMs: HOUR,
			maxDurationMs: 5_000,
		});
		expect(existsSync(lockedEntry), `a locked entry must never be size-evicted: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(unlockedOlder), "an older unlocked entry must be evicted once the cap is exceeded").toBeTruthy();
		expect(swept.removed, "only the unlocked entry is evicted").toEqual([unlockedOlder]);
		expect(swept.skippedLocked, `capacity eviction must count the locked entry exactly once: ${JSON.stringify(swept)}`).toBe(1);
		expect(swept.skippedActive, `skippedLocked must not inflate skippedActive: ${JSON.stringify(swept)}`).toBe(0);
		expect(swept.freedBytes >= 900, `freedBytes must account for the evicted entry: ${JSON.stringify(swept)}`).toBeTruthy();
	} finally {
		stopProbes(probes);
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp TTL sweep keeps an expired directory that holds its own live `.pi/steward-locks/*.sqlite`", async () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-lock-own-"));
	const tmpDir = projectTmpDir(root);
	mkdirSync(tmpDir, { recursive: true });
	const probes: Probe[] = [];

	try {
		const entry = join(tmpDir, "steward-own-locks");
		const ownLocks = join(entry, ".pi", "steward-locks");
		mkdirSync(ownLocks, { recursive: true });
		writeFileSync(join(entry, "artifact.log"), "payload", "utf8");
		const lockPath = join(ownLocks, "hold.sqlite");
		probes.push(await holdLockInChild(lockPath));
		const oldSec = (NOW - 30 * HOUR) / 1000;
		utimesSync(lockPath, oldSec, oldSec);
		utimesSync(`${lockPath}.ready`, oldSec, oldSec);
		utimesSync(join(entry, "artifact.log"), oldSec, oldSec);
		utimesSync(join(entry, ".pi"), oldSec, oldSec);
		utimesSync(ownLocks, oldSec, oldSec);
		utimesSync(entry, oldSec, oldSec);
		utimesSync(tmpDir, oldSec, oldSec);

		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(existsSync(entry), `a directory holding its own live lock must be kept: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(swept.removed, "nothing may be removed").toEqual([]);
		expect(swept.skippedLocked, `the self-locked directory must be counted into skippedLocked: ${JSON.stringify(swept)}`).toBe(1);
		expect(swept.skippedActive, `skippedLocked must not inflate skippedActive: ${JSON.stringify(swept)}`).toBe(0);
	} finally {
		stopProbes(probes);
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep resolves legacy .steward/tmp locks in the project itself, ignores parent-directory locks, and supports explicit lockRoot", async () => {
	const outer = mkdtempSync(join(tmpdir(), "project-tmp-legacy-outer-"));
	const root = join(outer, "project");
	const legacyTmp = join(root, ".steward", "tmp");
	const projectLocks = join(root, ".pi", "steward-locks", "teams", "default");
	const parentLocks = join(outer, ".pi", "steward-locks", "teams", "default");
	mkdirSync(legacyTmp, { recursive: true });
	mkdirSync(projectLocks, { recursive: true });
	mkdirSync(parentLocks, { recursive: true });
	const probes: Probe[] = [];

	try {
		const ownLocked = ageFile(legacyTmp, "steward-own-legacy.log", "x".repeat(200), 30 * HOUR);
		const parentDecoy = ageFile(legacyTmp, "steward-parent-decoy.log", "y".repeat(200), 30 * HOUR);
		const shortWork = ageFile(legacyTmp, "work", "z".repeat(200), 30 * HOUR);
		const freshLocked = ageFile(legacyTmp, "steward-fresh-own.log", "f", 10 * 60 * 1000);

		// Live lock inside the legacy project's own `.pi/steward-locks`: must protect `ownLocked`, while `freshLocked` counts as active.
		probes.push(await holdLockInChild(join(projectLocks, "worktree-own-legacy.sqlite")));
		probes.push(await holdLockInChild(join(projectLocks, "worktree-fresh-own.sqlite")));
		// A short 4-char entry (`work`) must not be shielded by an unrelated `workflow-9999` lock.
		probes.push(await holdLockInChild(join(projectLocks, "worktree-workflow-9999.sqlite")));
		// A live lock in the parent directory `outer/.pi/steward-locks` must never leak down into `root/.steward/tmp`.
		probes.push(await holdLockInChild(join(parentLocks, "worktree-parent-decoy.sqlite")));

		const swept = sweepProjectTmpDir(legacyTmp, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
		expect(existsSync(ownLocked), `legacy layout must still find <project>/.pi/steward-locks: ${JSON.stringify(swept)}`).toBeTruthy();
		expect(!existsSync(parentDecoy), "a parent project's lock must never shield legacy .steward/tmp entries").toBeTruthy();
		expect(!existsSync(shortWork), "a short entry name must not match a longer unrelated lock identity").toBeTruthy();
		expect(existsSync(freshLocked), "fresh entry must remain on disk").toBeTruthy();
		expect(swept.skippedLocked).toBe(1);
		expect(swept.skippedActive, "fresh-but-locked entry must count under skippedActive when not blocked by lock").toBe(1);

		// Explicit `lockRoot` overrides path detection even on a non-Steward custom temp directory.
		const customTmp = join(outer, "custom-scratch");
		mkdirSync(customTmp, { recursive: true });
		const customLocked = ageFile(customTmp, "steward-own-legacy.log", "c".repeat(100), 30 * HOUR);
		const customSwept = sweepProjectTmpDir(customTmp, {
			now: NOW,
			maxAgeMs: 24 * HOUR,
			maxBytes: 0,
			maxDurationMs: 5_000,
			lockRoot: projectLocks,
		});
		expect(existsSync(customLocked), "explicit lockRoot must protect matching entries on arbitrary tmp paths").toBeTruthy();
		expect(customSwept.skippedLocked).toBe(1);
	} finally {
		stopProbes(probes);
		rmSync(outer, { recursive: true, force: true });
	}
});

it("project tmp lock probe never resurrects a removed worktree lock file and stays safe alongside acquireWorktreeLock(shared)", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-no-resurrect-"));
	const tmpDir = projectTmpDir(root);
	const locks = stewardPaths(root, "default").locks;
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(locks, { recursive: true });

	try {
		const vanishedLock = join(locks, "worktree-vanished-task.sqlite");
		const releaseVanished = acquireWorktreeLock(vanishedLock, "exclusive");
		expect(removeHeldLockFile(vanishedLock, releaseVanished), "fixture: vanished lock must be unlinked first").toBe(true);
		expect(!existsSync(vanishedLock), "fixture: unlinked lock must not exist before sweep").toBe(true);

		const oldEntry = ageFile(tmpDir, "steward-vanished-task.log", "old", 30 * HOUR);
		const liveWorktreeLock = join(locks, "worktree-live-shared.sqlite");
		const releaseShared = acquireWorktreeLock(liveWorktreeLock, "shared");
		try {
			const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0, maxDurationMs: 5_000 });
			expect(!existsSync(oldEntry), "entry whose lock was removed must be TTL-swept").toBeTruthy();
			expect(!existsSync(vanishedLock), "sweeping must never recreate a 0-byte worktree-*.sqlite file").toBe(true);
			expect(swept.removed).toEqual([oldEntry]);
		} finally {
			releaseShared();
		}

		// After the sweep probe finishes, concurrent `shared` lock acquisition on a live lock file succeeds cleanly.
		const reacquired = acquireWorktreeLock(liveWorktreeLock, "shared");
		reacquired();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
