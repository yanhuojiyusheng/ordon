import { existsSync, linkSync, lstatSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { acquireProjectLock, withWorktreeLockRegistry } from "../../project/lock.js";
import { readRegularFileDetailedSync, readRegularFileSync } from "../safe-read-file.js";

const LOCK_SIDECAR_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;

/**
 * Acquire a single-task `worktree-*.sqlite` lock through the fixed resident `worktree-locks.sqlite` sequencer:
 * guaranteeing that open/lock and `removeHeldLockFile`'s unlink+close exclude each other strictly, removing the POSIX double-inode race.
 */
export function acquireWorktreeLock(lockPath: string, mode: "shared" | "exclusive" = "exclusive"): () => void {
	return withWorktreeLockRegistry(lockPath, () => acquireProjectLock(lockPath, mode, 0));
}

/**
 * Under the protection of the resident `worktree-locks.sqlite` serializer, clean up an unowned `worktree-*.sqlite` (and companions) already held exclusively and close the handle:
 * any other process must obtain `worktree-locks.sqlite` before opening that path, so no new process can open the new inode before unlink + release completes.
 */
export function removeHeldLockFile(lockPath: string, release: () => void): boolean {
	const tryUnlinkAll = (): boolean => {
		for (const suffix of LOCK_SIDECAR_SUFFIXES) {
			rmSync(`${lockPath}${suffix}`, { force: true });
		}
		return !existsSync(lockPath);
	};
	const unlinkAndClose = (): boolean => {
		let unlinked = false;
		try {
			unlinked = tryUnlinkAll();
		} catch {
			unlinked = false;
		}
		try {
			release();
		} catch {
			// Ignore handle-close errors.
		}
		if (!unlinked && existsSync(lockPath)) {
			try {
				return tryUnlinkAll();
			} catch {
				return false;
			}
		}
		return unlinked;
	};
	try {
		return withWorktreeLockRegistry(lockPath, unlinkAndClose);
	} catch {
		// On registry-lock errors, release the old handle only and never delete the lock file directly, preserving the POSIX invariant.
		try {
			release();
		} catch {
			// Ignore handle-close errors.
		}
		return false;
	}
}

/** Grace period when the placeholder content is not yet parseable (the holder just opened it, nothing written); treated as alive within this window and never deleted. */
const CLAIM_PARSE_GRACE_MS = 5_000;

/**
 * Maximum lifetime of a placeholder. Placeholders exist only during `git worktree add` (seconds); remains older than this are certainly crash leftovers:
 * `kill(pid, 0)` alone would be fooled by PID reuse, and that taskId would never get a tree again.
 */
const CLAIM_MAX_AGE_MS = 10 * 60_000;

/**
 * Placeholder mutual exclusion: concurrent tree creation for the same taskId lets only one process reach `git worktree add`.
 * `wx` creation is atomic and the loser steps aside at once; the placeholder stores the holder fingerprint `pid:starttimeTicks`, and readers compare ticks to detect PID reuse.
 * Liveness judgement needs a grace window: there is an instant between `open(wx)` and writing the pid when the file is empty, and "unparseable" read then must not count as stale.
 */
export function claimWorktree(path: string): boolean {
	const claim = `${path}.claim`;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			writeFileSync(claim, claimFingerprint(), { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
			const judged = claimIdentity(claim);
			const verdict = claimVerdict(claim);
			if (verdict === "live") return false;
			// The placeholder name was created as a directory or a FIFO/special file: we only write regular files, so this is always a leftover,
			// and blocking on it would make that taskId never get a tree again. Only after `lstat` confirms a non-regular entry is it deleted and reclaimed;
			// if deletion fails, skip this round (EACCES files cannot be read and never reach here).
			if (verdict === "stale" && claimIsNonRegular(claim)) {
				try {
					rmSync(claim, { recursive: true, force: true });
				} catch {
					continue;
				}
				continue;
			}
			// Between judging stale and reclaiming there must be no direct `rmSync` + `wx`: two processes would delete each other's fresh placeholder and both claim it.
			// Reclaim must take over atomically — rename to an exclusive name carrying its own pid; only the successful rename may delete the remains and reclaim.
			const seized = `${claim}.stale.${process.pid}.${attempt}`;
			// Unit tests use it to widen the "judged to act" window so this race is reproducible (see the delay cases in worktree.mjs).
			const delayMs = Number(process.env.PI_ORDON_TEST_CLAIM_DELAY_MS ?? 0);
			if (delayMs > 0) {
				// Test handshake: write the "judged stale, not yet seized" signal, then wait for the parent process to confirm the file before seizing.
				// Signalling and then sleeping for a fixed duration makes the parent miss the window when paused or under load, and the case misjudges.
				// Without a confirmation-file env var it falls back to the old "fixed window" behavior (production paths are unaffected).
				pauseAtTestGate(
					"PI_ORDON_TEST_CLAIM_SIGNAL_FILE",
					"PI_ORDON_TEST_CLAIM_ACK_FILE",
					delayMs,
				);
			}
			try {
				renameSync(claim, seized);
			} catch {
				// Someone seized it first: re-judge in a loop; the next round usually hits their fresh placeholder and gives up.
				continue;
			}
			// rename only guarantees moving the file called by this name right now: between judgement and rename the original holder may have released it,
			// and someone else may have created a new placeholder with `wx` immediately. If what was moved is not the one judged (content/inode changed), it must be put back as-is,
			// otherwise someone's live placeholder would be deleted and both processes enter `git worktree add`.
			if (!sameClaim(seized, judged)) {
				// Unit tests widen the window from "renamed" to "put back" so a third party can re-claim (see worktree.mjs).
				const restoreDelayMs = Number(process.env.PI_ORDON_TEST_CLAIM_RESTORE_DELAY_MS ?? 0);
				if (restoreDelayMs > 0) {
					// The second window also uses the handshake: first report "moved, not yet returned", then wait for the parent to set up the third party's placeholder.
					pauseAtTestGate(
						"PI_ORDON_TEST_CLAIM_RESTORE_SIGNAL_FILE",
						"PI_ORDON_TEST_CLAIM_RESTORE_ACK_FILE",
						restoreDelayMs,
					);
				}
				// Put it back with a hard link: an existing target gives EEXIST (an atomic failure), unlike rename which would overwrite the third party's live placeholder.
				// On EEXIST give up — the third party's placeholder is untouched and the seized one is left for prune to reclaim by fingerprint.
				try {
					linkSync(seized, claim);
					rmSync(seized, { force: true });
				} catch {
					// The price of zero overwrite risk is a possible seized leftover, left to prune.
				}
				return false;
			}
			rmSync(seized, { force: true });
		}
	}
	return false;
}

/** The placeholder seen when judging stale: holder pid and inode, used to confirm the seized one is still the judged one. */
export function claimIdentity(claim: string): { raw: string; ino: number } | null {
	try {
		// Non-blocking read: a FIFO/special placeholder at the claim path reads as "no identity" instead of hanging the caller.
		const text = readRegularFileSync(claim);
		if (text === undefined) return null;
		return { raw: text.trim(), ino: statSync(claim).ino };
	} catch {
		return null;
	}
}

export function sameClaim(candidate: string, judged: { raw: string; ino: number } | null): boolean {
	if (!judged) return false;
	const now = claimIdentity(candidate);
	return now !== null && now.raw === judged.raw && now.ino === judged.ino;
}

/** Holder fingerprint written into the placeholder: `pid:starttimeTicks`. Readers compare the same ticks directly, no HZ needed; when `/proc` is unavailable (win32) they fall back to a bare pid. */
function claimFingerprint(): string {
	const ticks = procStartTicks(process.pid);
	return ticks === null ? String(process.pid) : `${process.pid}:${ticks}`;
}

/** Field 22 of `/proc/<pid>/stat`: clock ticks at process start (not converted to time, directly comparable). Returns null when unreadable. */
function procStartTicks(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		return Number.isFinite(ticks) ? ticks : null;
	} catch {
		return null;
	}
}

/** Only when `lstat` confirms this path is not a regular file (a placeholder name created as a directory or a FIFO/special entry) may it be deleted as a leftover. */
export function claimIsNonRegular(claim: string): boolean {
	try {
		return !lstatSync(claim).isFile();
	} catch {
		return false;
	}
}

export function claimVerdict(claim: string): "live" | "stale" | "gone" {
	// Non-blocking read: a FIFO/special placeholder at the claim path is judged a leftover instead of hanging the caller.
	const read = readRegularFileDetailedSync(claim);
	if (!read.ok) {
		// Currently being reclaimed by its holder: do not delete and do not guess; just try to claim again.
		if (read.reason === "missing") return "gone";
		// The placeholder name was created as a directory or a FIFO/special file: we only write regular files, so this is always a leftover; stale judgement is left to the caller to delete and re-claim.
		// EACCES (no read permission) keeps throwing, and the caller skips it.
		if (read.reason === "not-regular" || read.reason === "fifo") return "stale";
		throw read.error;
	}
	const raw = read.text.trim();
	let mtimeMs: number;
	try {
		mtimeMs = statSync(claim).mtimeMs;
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return "gone";
		throw error;
	}
	const ageMs = Date.now() - mtimeMs;
	const owner = Number.parseInt(raw, 10);
	// Ask about the pid's liveness first: a live holder is never touched even if the placeholder is over-age (sessions running for ten-odd hours are common).
	if (Number.isFinite(owner) && owner > 0) {
		if (!processAlive(owner)) return "stale";
		// The new format carries a `starttimeTicks` fingerprint: compare ticks directly — a mismatch means this pid was reused by another process,
		// stale regardless of age; when `/proc` is unreadable (non-Linux, across namespaces) the fingerprint cannot be compared and the age gate applies.
		const ticks = Number(raw.slice(raw.indexOf(":") + 1));
		if (raw.includes(":") && Number.isFinite(ticks)) {
			const now = procStartTicks(owner);
			if (now === null) return ageMs > CLAIM_MAX_AGE_MS ? "stale" : "live";
			return now === ticks ? "live" : "stale";
		}
		// The old format has only a pid: no fingerprint to compare, so on over-age re-check the /proc start time (PID-reuse fallback).
		if (ageMs > CLAIM_MAX_AGE_MS) return pidStartedAfter(owner, mtimeMs) ? "stale" : "live";
		return "live";
	}
	return ageMs > CLAIM_PARSE_GRACE_MS ? "stale" : "live";
}

/** Whether the pid of an over-age placeholder started only after the placeholder was written, i.e. an unrelated process (PID reuse). On platforms without `/proc` (macOS/Windows), falls back to the age gate just like fingerprinted claims do when `/proc` is unavailable. */
function pidStartedAfter(pid: number, claimMtimeMs: number): boolean {
	if (process.platform !== "linux") return true;
	try {
		// An empty cmdline = zombie/terminated: no real holder, no need to look at the start time.
		if (readFileSync(`/proc/${pid}/cmdline`, "utf8").trim() === "") return true;
	} catch {
		return false;
	}
	const ticks = procStartTicks(pid);
	if (ticks === null) return false;
	const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	if (!Number.isFinite(uptimeSec)) return false;
	// Leave 1s of margin: the ordering of placeholder write and process start already jitters within the same second.
	return Date.now() - (uptimeSec - ticks / 100) * 1000 > claimMtimeMs + 1_000;
}

/** Delete only the placeholder this run wrote: finally must never clear a claim someone else just won. */
export function releaseClaim(path: string): void {
	const claim = `${path}.claim`;
	try {
		// Non-blocking read: a FIFO/special claim placeholder is not ours, so there is nothing to clean up.
		const text = readRegularFileSync(claim);
		if (text === undefined) return;
		const raw = text.trim();
		// Both the new fingerprint (`pid:starttimeTicks`) and the old format (bare pid) must be recognized as ours.
		if (raw === String(process.pid) || raw.startsWith(`${process.pid}:`)) rmSync(claim, { force: true });
	} catch {
		// Already reclaimed or handed over: no cleanup needed.
	}
}

export function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Test-only "pause point": widen the window from "judged/moved" to "act next" until the test process confirms the file landed.
 *
 * It used to be just `sleepSync(delayMs)`, and the parent had to finish the placeholder within a fixed budget — when the parent was paused or the machine loaded
 * beyond the budget the window had already closed, and the test misjudged by the outcome (give-up/success) instead of failing clearly by timeout.
 * Now it is a two-way handshake: write signalFile meaning "I am parked in the window", then wait for ackFile to continue;
 * both sides have explicit bounds (delayMs is a hard cap, never unbounded). Production behavior is unchanged without these two env vars.
 */
export function pauseAtTestGate(signalFileEnv: string, ackFileEnv: string, delayMs: number): void {
	const signalFile = process.env[signalFileEnv];
	const ackFile = process.env[ackFileEnv];
	const deadline = Date.now() + delayMs;
	const signal = () => {
		if (!signalFile) return;
		try {
			writeFileSync(signalFile, claimFingerprint());
		} catch {
			// Pure test signal: a failed write does not affect tree creation itself.
		}
	};
	if (!ackFile) {
		// No handshake peer: keep the old behavior (only widen a fixed window).
		signal();
		sleepSync(delayMs);
		return;
	}
	signal();
	while (!existsSync(ackFile) && Date.now() < deadline) sleepSync(20);
	if (!existsSync(ackFile)) throw new Error(`test handshake did not confirm within ${delayMs}ms: ${ackFile}`);
	try {
		unlinkSync(ackFile);
	} catch {
		// The confirmation file being cleaned up by the peer also allows continuing.
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === "EPERM";
	}
}
