/**
 * Host-side atomic storage for per-task content-addressed worktree verification results.
 *
 * Stored under `.pi/steward/teams/<name>/verification/<safeTaskId>.json` (M13-redacted, bounded to
 * `MAX_VERIFICATION_ENTRIES` newest entries, deduplicated per `(relCwd, normalizedCommand)`).
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { redactCommandSecrets } from "./report.js";
import {
	MAX_VERIFICATION_ENTRIES,
	normalizeVerificationCommand,
	normalizeVerificationLedgerLenient,
	type WorktreeVerificationEntry,
	type WorktreeVerificationLedger,
} from "./verification.js";

function safeTaskSegment(taskId: string): string {
	return taskId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 96) || "task";
}

export function verificationFileOf(stewardRoot: string, taskId: string): string {
	return join(stewardRoot, "verification", `${safeTaskSegment(taskId)}.json`);
}

export function readTaskVerification(paths: Pick<StewardPaths, "root">, taskId: string): WorktreeVerificationLedger {
	const file = verificationFileOf(paths.root, taskId);
	if (!existsSync(file)) return { version: 1, taskId, entries: [] };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return normalizeVerificationLedgerLenient(raw, taskId) ?? { version: 1, taskId, entries: [] };
	} catch {
		return { version: 1, taskId, entries: [] };
	}
}

export function recordTaskVerification(
	paths: Pick<StewardPaths, "root">,
	taskId: string,
	entry: Omit<WorktreeVerificationEntry, "normalizedCommand"> & { normalizedCommand?: string },
): WorktreeVerificationLedger {
	const cleanCommand = redactCommandSecrets(entry.command).trim();
	const normalizedCommand = normalizeVerificationCommand(entry.normalizedCommand ?? cleanCommand);
	const relCwd = entry.relCwd.trim() || ".";
	const sanitized: WorktreeVerificationEntry = {
		command: cleanCommand,
		normalizedCommand,
		relCwd,
		fingerprint: entry.fingerprint.trim(),
		ok: entry.ok,
		exitCode: entry.exitCode,
		durationMs: Math.max(0, Math.floor(entry.durationMs)),
		source: entry.source,
		...(entry.actor?.trim() ? { actor: entry.actor.trim() } : {}),
		...(entry.summary?.length ? { summary: entry.summary } : {}),
		...(entry.errorSnippet?.trim() ? { errorSnippet: redactCommandSecrets(entry.errorSnippet.trim()) } : {}),
		...(entry.logPath?.trim() ? { logPath: entry.logPath.trim() } : {}),
		at: Math.floor(entry.at),
	};

	const current = readTaskVerification(paths, taskId);
	const deduped = current.entries.filter(
		(existing) => !(existing.relCwd === sanitized.relCwd && existing.normalizedCommand === sanitized.normalizedCommand),
	);
	deduped.push(sanitized);
	const next: WorktreeVerificationLedger = {
		version: 1,
		taskId,
		entries: deduped.slice(-MAX_VERIFICATION_ENTRIES),
	};

	const file = verificationFileOf(paths.root, taskId);
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeJsonAtomic(file, next);
	} catch {
		// Best-effort verification cache write must never block execution.
	}
	return next;
}

export function clearTaskVerification(paths: Pick<StewardPaths, "root">, taskId: string): void {
	const file = verificationFileOf(paths.root, taskId);
	try {
		if (existsSync(file)) rmSync(file, { force: true });
	} catch {
		// Best-effort cleanup.
	}
}
