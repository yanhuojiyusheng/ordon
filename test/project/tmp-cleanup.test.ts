import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { acquireProjectLock, WORKTREE_LOCK_REGISTRY_FILE } from "../../src/project/lock.ts";
import { projectTmpDir, stewardPaths } from "../../src/project/paths.ts";
import { sweepProjectTmpDir } from "../../src/project/tmp-cleanup.ts";
import { acquireWorktreeLock, removeHeldLockFile } from "../../src/workflow/worktree.ts";
import { type Probe, spawnProbe } from "../helpers/child-probe.ts";

describe("tmp-cleanup-nested-locks", () => {
	/** Regression cover: temp-dir own-lock detection must scan current per-team locks and legacy flat locks. */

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
});

describe("tmp-cleanup-project-locks", () => {
	/** Regression cover for the project-level `.pi/steward/tmp` sweep: TTL and size eviction must both honour live Steward locks. */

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
});

describe("tmp-cleanup-scan-truncation", () => {
	/**
	 * Regression cover for the project-level `.pi/steward/tmp` sweep: a scan cut short by the depth limit or the node budget
	 * reports only a lower bound on the entry's age and size, so the entry must be kept instead of recursively deleted.
	 */

	const HOUR = 60 * 60 * 1000;
	const NOW = 2_000_000_000_000;
	const OLD = 48 * HOUR;
	/** Long enough that the TTL branch never fires, so a test can isolate the size-eviction branch. */
	const NEVER_STALE = 1000 * HOUR;

	/** Stamp a path to `NOW - ageMs` so the sweep sees it as `ageMs` old. */
	function age(path: string, ageMs: number): void {
		const seconds = (NOW - ageMs) / 1000;
		utimesSync(path, seconds, seconds);
	}

	it("project tmp sweep keeps a directory whose fresh file sits past the depth limit (the truncated scan cannot prove it stale)", () => {
		const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-depth-"));
		try {
			const tmpDir = projectTmpDir(root);
			mkdirSync(tmpDir, { recursive: true });
			const entry = join(tmpDir, "steward-deep-fresh");
			mkdirSync(entry, { recursive: true });
			// The deepest directory the budgeted scan inspects is `entry/d0/.../d6`; the fresh file lives one level below it.
			let deepest = entry;
			for (let i = 0; i < 7; i++) {
				deepest = join(deepest, `d${i}`);
				mkdirSync(deepest, { recursive: true });
			}
			writeFileSync(join(deepest, "fresh.log"), "still being written\n", "utf8");
			// Everything the scan can see is old; only the unseen leaf is fresh.
			age(join(deepest, "fresh.log"), 0);
			for (let i = 6; i >= 0; i--) {
				const level = i === 0 ? entry : join(entry, ...Array.from({ length: i }, (_, k) => `d${k}`));
				age(level, OLD);
			}
			age(entry, OLD);
			const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
			expect(swept.removed, `an incomplete scan must never delete: ${JSON.stringify(swept)}`).toEqual([]);
			expect(existsSync(join(deepest, "fresh.log")), "the fresh file below the depth limit must survive").toBe(true);
			expect(swept.skippedActive, "the kept entry counts as active").toBeGreaterThanOrEqual(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("project tmp sweep keeps a directory whose node budget ran out, under both TTL and size eviction", () => {
		const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-budget-"));
		try {
			const tmpDir = projectTmpDir(root);
			mkdirSync(tmpDir, { recursive: true });
			const entry = join(tmpDir, "steward-wide-stale");
			mkdirSync(entry, { recursive: true });
			// 600 entries exceed the 500-node scan budget: the sweep stops before it has seen the whole directory.
			for (let i = 0; i < 600; i++) {
				const file = join(entry, `chunk-${String(i).padStart(3, "0")}.log`);
				writeFileSync(file, "old\n", "utf8");
				age(file, OLD);
			}
			age(entry, OLD);
			// TTL branch: everything visible is old, yet the entry must survive because the scan was truncated.
			const ttl = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
			expect(ttl.removed, `a truncated TTL scan must never delete: ${JSON.stringify(ttl)}`).toEqual([]);
			expect(existsSync(entry), "the truncated entry must survive the TTL sweep").toBe(true);
			// Size branch: same rule, no eviction either.
			const sized = sweepProjectTmpDir(tmpDir, {
				now: NOW,
				maxAgeMs: NEVER_STALE,
				maxBytes: 1,
				activeProtectMs: 0,
			});
			expect(sized.removed, `a truncated size scan must never evict: ${JSON.stringify(sized)}`).toEqual([]);
			expect(existsSync(entry), "the truncated entry must survive the size sweep").toBe(true);
			expect(sized.skippedActive).toBeGreaterThanOrEqual(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("project tmp sweep still deletes a fully scanned stale directory and still keeps a fully scanned fresh one", () => {
		const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-complete-"));
		try {
			const tmpDir = projectTmpDir(root);
			mkdirSync(tmpDir, { recursive: true });
			const stale = join(tmpDir, "steward-stale-complete");
			writeFileSync(join(tmpDir, "steward-stale-file.log"), "old\n", "utf8");
			age(join(tmpDir, "steward-stale-file.log"), OLD);
			mkdirSync(join(stale, "nested"), { recursive: true });
			writeFileSync(join(stale, "nested", "old.log"), "old\n", "utf8");
			age(join(stale, "nested", "old.log"), OLD);
			age(join(stale, "nested"), OLD);
			age(stale, OLD);
			const fresh = join(tmpDir, "steward-fresh-complete");
			mkdirSync(fresh, { recursive: true });
			writeFileSync(join(fresh, "fresh.log"), "new\n", "utf8");
			age(join(fresh, "fresh.log"), 0);
			age(fresh, 0);
			const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
			expect([...swept.removed].sort(), `fully inspected stale entries must still be swept: ${JSON.stringify(swept)}`).toEqual(
				[join(tmpDir, "steward-stale-complete"), join(tmpDir, "steward-stale-file.log")].sort(),
			);
			expect(existsSync(fresh), "a fully inspected fresh entry must survive").toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("project tmp sweep counts a truncated entry into `skippedActive` exactly once across the TTL and size branches", () => {
		const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-count-"));
		try {
			const tmpDir = projectTmpDir(root);
			mkdirSync(tmpDir, { recursive: true });
			const entry = join(tmpDir, "steward-deep-count");
			mkdirSync(entry, { recursive: true });
			// One directory below the deepest inspectable level is enough to mark the scan incomplete.
			let deepest = entry;
			for (let i = 0; i < 8; i++) {
				deepest = join(deepest, `d${i}`);
				mkdirSync(deepest, { recursive: true });
				age(deepest, OLD);
			}
			// A visible payload gives the entry a non-zero size, so the size branch really revisits it after the TTL branch.
			writeFileSync(join(entry, "d0", "visible.log"), "old payload\n", "utf8");
			age(join(entry, "d0", "visible.log"), OLD);
			age(entry, OLD);
			// TTL branch first (everything visible is old, yet incomplete), then the size branch protects it again.
			const swept = sweepProjectTmpDir(tmpDir, {
				now: NOW,
				maxAgeMs: 24 * HOUR,
				maxBytes: 1,
				activeProtectMs: 0,
			});
			expect(swept.removed, `an incomplete scan must never delete: ${JSON.stringify(swept)}`).toEqual([]);
			expect(swept.skippedActive, "one protected entry must not be counted twice").toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
