/**
 * Host-side atomic storage for per-task content-addressed worktree verification results.
 *
 * Stored under `.pi/ordon/teams/<name>/verification/<safeTaskId>.json` (M13-redacted, bounded to
 * `MAX_VERIFICATION_ENTRIES` newest entries, deduplicated per `(relCwd, normalizedCommand, fingerprint)`).
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLock } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import { safeTaskVerificationSegment, VERIFICATION_DIR_NAME } from "../project/state-paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { incrementOpsCounters } from "./ops-counters.js";
import { redactCommandSecrets } from "./report.js";
import { readRegularFileSync } from "./safe-read-file.js";
import {
	isTrustworthyVerificationCommand,
	MAX_VERIFICATION_ENTRIES,
	normalizeVerificationCommand,
	normalizeVerificationLedgerLenient,
	type SnapshotVerificationMeta,
	type WorktreeVerificationEntry,
	type WorktreeVerificationLedger,
} from "./verification.js";

function safeTaskSegment(taskId: string): string {
	return safeTaskVerificationSegment(taskId) || "task";
}

export function verificationFileOf(ordonRoot: string, taskId: string): string {
	return join(ordonRoot, VERIFICATION_DIR_NAME, `${safeTaskSegment(taskId)}.json`);
}

export const VERIFICATION_LOCK_FILE = "verification.sqlite";

/**
 * Shared lock file guarding verification ledger read-modify-write cycles.
 * Uses `paths.locks` (`.pi/ordon-locks/teams/<name>/verification.sqlite`) whenever available so per-task `.lock`
 * files never accumulate inside the team's `verification/` state directory; falls back to one shared lock under
 * `verification/` for unit tests that only pass `{ root }`.
 */
export function verificationLockPath(
	paths: Pick<OrdonPaths, "root"> & Partial<Pick<OrdonPaths, "locks">>,
): string {
	return paths.locks ? join(paths.locks, VERIFICATION_LOCK_FILE) : join(paths.root, "verification", VERIFICATION_LOCK_FILE);
}

export interface VerificationStats {
	totalVerifyRuns: number;
	totalVerifyDurationMs: number;
	duplicateVerifyRuns: number;
	duplicateVerifyDurationMs: number;
}

/** Aggregate one task's recorded verification runs and redundant repeats (within that ledger only). */
export function summarizeVerificationStats(ledger: WorktreeVerificationLedger | undefined): VerificationStats {
	let totalVerifyRuns = 0;
	let totalVerifyDurationMs = 0;
	let duplicateVerifyRuns = 0;
	let duplicateVerifyDurationMs = 0;
	for (const entry of ledger?.entries ?? []) {
		const repeats = Math.max(0, entry.repeatCount ?? 0);
		const repeatMs = Math.max(0, entry.repeatDurationMs ?? 0);
		const dur = Math.max(0, entry.durationMs);
		totalVerifyRuns += 1 + repeats;
		totalVerifyDurationMs += dur + repeatMs;
		duplicateVerifyRuns += repeats;
		duplicateVerifyDurationMs += repeatMs;
	}
	return { totalVerifyRuns, totalVerifyDurationMs, duplicateVerifyRuns, duplicateVerifyDurationMs };
}

export function readTaskVerification(paths: Pick<OrdonPaths, "root">, taskId: string): WorktreeVerificationLedger {
	const empty: WorktreeVerificationLedger = { version: 1, taskId, entries: [] };
	// Non-blocking read: a FIFO/special file at the ledger path degrades to an empty ledger instead of hanging.
	const text = readRegularFileSync(verificationFileOf(paths.root, taskId));
	if (text === undefined) return empty;
	try {
		const raw = JSON.parse(text) as unknown;
		return normalizeVerificationLedgerLenient(raw, taskId) ?? empty;
	} catch {
		return empty;
	}
}

export function recordTaskVerification(
	paths: Pick<OrdonPaths, "root"> & Partial<Pick<OrdonPaths, "locks">>,
	taskId: string,
	entry: Omit<WorktreeVerificationEntry, "normalizedCommand"> & { normalizedCommand?: string },
	options?: { snapshot?: SnapshotVerificationMeta },
): WorktreeVerificationLedger {
	const cleanCommand = redactCommandSecrets(entry.command).trim();
	const isReviewAttestation =
		entry.source === "reviewer" &&
		entry.verificationScope === "git_tree" &&
		cleanCommand.toLowerCase().startsWith("review:");
	if (!isReviewAttestation && !isTrustworthyVerificationCommand(cleanCommand)) {
		// Pipes/background/compound commands cannot prove verification success; never record them as cacheable passes.
		return readTaskVerification(paths, taskId);
	}
	const normalizedCommand = isReviewAttestation
		? (entry.normalizedCommand?.trim() || `review:${entry.verificationId?.trim() || taskId}`)
		: normalizeVerificationCommand(entry.normalizedCommand ?? cleanCommand);
	const relCwd = entry.relCwd.trim() || ".";
	const sanitized: WorktreeVerificationEntry = {
		...(entry.verificationId?.trim() ? { verificationId: redactCommandSecrets(entry.verificationId.trim()) } : {}),
		command: cleanCommand,
		normalizedCommand,
		relCwd,
		fingerprint: entry.fingerprint.trim(),
		...(entry.contentDigest?.trim() ? { contentDigest: entry.contentDigest.trim() } : {}),
		ok: entry.ok,
		exitCode: entry.exitCode,
		durationMs: Math.max(0, Math.floor(entry.durationMs)),
		source: entry.source,
		...(entry.verificationScope ? { verificationScope: entry.verificationScope } : {}),
		...(entry.actor?.trim() ? { actor: entry.actor.trim() } : {}),
		...(entry.summary?.length ? { summary: entry.summary } : {}),
		...(entry.errorSnippet?.trim() ? { errorSnippet: redactCommandSecrets(entry.errorSnippet.trim()) } : {}),
		...(entry.logPath?.trim() ? { logPath: entry.logPath.trim() } : {}),
		at: Math.floor(entry.at),
	};

	const file = verificationFileOf(paths.root, taskId);
	try {
		return withFileLock(verificationLockPath(paths), () => {
			const current = readTaskVerification(paths, taskId);
			// Dedupe per content fingerprint: identical content folds into repeat counters, while a run on changed
			// content keeps its own entry so prior run counts/durations survive summarizeVerificationStats totals
			// (and cross-ledger duplicate detection) instead of being erased by the latest revision's replace.
			const sameKey = (existing: WorktreeVerificationEntry): boolean =>
				existing.relCwd === sanitized.relCwd &&
				existing.normalizedCommand === sanitized.normalizedCommand &&
				existing.fingerprint === sanitized.fingerprint &&
				existing.verificationScope === sanitized.verificationScope;
			const priorSameContent = current.entries.find(sameKey);
			if (priorSameContent) {
				// Keep the first run's durationMs and accumulate every repeat separately so total = first + repeats.
				sanitized.repeatCount = (priorSameContent.repeatCount ?? 0) + 1;
				sanitized.repeatDurationMs = (priorSameContent.repeatDurationMs ?? 0) + sanitized.durationMs;
				sanitized.durationMs = priorSameContent.durationMs;
				// Preserve when this content was first verified even though `at` advances to the latest repeat.
				const firstAt = priorSameContent.firstAt ?? priorSameContent.at;
				if (firstAt > 0) sanitized.firstAt = firstAt;
			}
			const deduped = current.entries.filter((existing) => !sameKey(existing));
			deduped.push(sanitized);
			const snapshotMeta = options?.snapshot ?? current.snapshot;
			const next: WorktreeVerificationLedger = {
				version: 1,
				taskId,
				entries: deduped.slice(-MAX_VERIFICATION_ENTRIES),
				...(snapshotMeta ? { snapshot: snapshotMeta } : {}),
			};

			try {
				mkdirSync(dirname(file), { recursive: true });
				writeJsonAtomic(file, next);
			} catch {
				// Best-effort verification cache write must never block execution.
			}
			return next;
		});
	} catch {
		// Best-effort verification cache write (including lock contention) must never block execution.
		return readTaskVerification(paths, taskId);
	}
}

/**
 * Rebind verification entries recorded on a dirty working tree immediately prior to a step
 * checkpoint commit (`checkpointSharedWorktreeForStep`) onto the exact post-commit Git tree digest
 * and fingerprint.
 *
 * Only entries whose `contentDigest === preDigest` (or `fingerprint === preFingerprint`) are rebound:
 * if the worker modified files *after* running a check and before calling `deliver()`, the pre-commit
 * digest differs and the stale check stays accurately stale.
 */
export function rebindVerificationEntriesAfterCheckpoint(
	paths: Pick<OrdonPaths, "root"> & Partial<Pick<OrdonPaths, "locks">>,
	taskIds: readonly string[],
	opts: {
		preFingerprint?: string;
		postFingerprint?: string;
		preDigest?: string;
		postDigest?: string;
	},
): number {
	const ids = [...new Set(taskIds.map((id) => id.trim()).filter(Boolean))];
	if (ids.length === 0) return 0;
	const preFp = opts.preFingerprint?.trim() || undefined;
	const postFp = opts.postFingerprint?.trim() || undefined;
	const preDigest = opts.preDigest?.trim() || undefined;
	const postDigest = opts.postDigest?.trim() || undefined;
	if ((!preFp && !preDigest) || (!postFp && !postDigest)) return 0;
	try {
		return withFileLock(verificationLockPath(paths), () => {
			let updatedCount = 0;
			for (const taskId of ids) {
				const file = verificationFileOf(paths.root, taskId);
				if (!existsSync(file)) continue;
				const current = readTaskVerification(paths, taskId);
				if (current.entries.length === 0) continue;
				let changed = false;
				const nextEntries = current.entries.map((entry) => {
					const matched =
						(preDigest !== undefined && entry.contentDigest === preDigest) ||
						(preFp !== undefined && entry.fingerprint === preFp);
					if (!matched) return entry;
					changed = true;
					updatedCount += 1;
					return {
						...entry,
						...(postFp ? { fingerprint: postFp } : {}),
						...(postDigest ? { contentDigest: postDigest } : {}),
					};
				});
				if (!changed) continue;
				try {
					writeJsonAtomic(file, { ...current, entries: nextEntries });
				} catch {
					// Best-effort rebind must never block step settlement.
				}
			}
			return updatedCount;
		});
	} catch {
		return 0;
	}
}

export function clearTaskVerification(
	paths: Pick<OrdonPaths, "root"> & Partial<Pick<OrdonPaths, "locks">>,
	taskId: string,
	options?: { reason?: "expired" | "settled" },
): void {
	const file = verificationFileOf(paths.root, taskId);
	let expiredEntries = 0;
	const countAsExpired = options?.reason !== "settled";
	try {
		withFileLock(verificationLockPath(paths), () => {
			if (existsSync(file)) {
				if (countAsExpired) {
					const existing = readTaskVerification(paths, taskId);
					if (existing.entries.length > 0) expiredEntries = 1;
				}
				rmSync(file, { force: true });
			}
		});
	} catch {
		// Best-effort cleanup.
	}
	if (expiredEntries > 0) {
		incrementOpsCounters(paths, { verificationsExpired: expiredEntries });
	}
}

/** Read all persisted per-task verification ledgers under `<ordonRoot>/verification/` (read-only, best-effort). */
export function readAllTaskVerifications(paths: Pick<OrdonPaths, "root">): WorktreeVerificationLedger[] {
	const dir = join(paths.root, "verification");
	if (!existsSync(dir)) return [];
	let files: string[];
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
	} catch {
		return [];
	}
	const out: WorktreeVerificationLedger[] = [];
	for (const file of files) {
		// Non-blocking read: a FIFO/special file in the ledger directory is skipped instead of hanging the sweep.
		const text = readRegularFileSync(join(dir, file));
		if (text === undefined) continue;
		try {
			const raw = JSON.parse(text) as unknown;
			const fallbackId = file.slice(0, -5);
			const ledger = normalizeVerificationLedgerLenient(raw, fallbackId);
			if (ledger && ledger.entries.length > 0) out.push(ledger);
		} catch {
			// Skip unreadable or corrupt verification ledgers.
		}
	}
	return out;
}
