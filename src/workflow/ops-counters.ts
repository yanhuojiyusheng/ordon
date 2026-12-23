/**
 * Objective team-level operational event counters (`.pi/steward/teams/<name>/ops-counters.json`).
 *
 * Stores strictly non-negative integer counts of mechanical runtime events — notification emissions,
 * deliveries, stale suppressions, worktree syncs, integration conflicts, snapshot creations/cleanups,
 * and verification expirations — with zero free text, zero PII, zero subjective scoring, and zero
 * default model-context injection. Surfaced on demand only in `/steward cost`.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLock } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { readRegularFileSync } from "./safe-read-file.js";

export const OPS_COUNTERS_FILENAME = "ops-counters.json";
export const OPS_COUNTERS_LOCK_FILE = "ops-counters.sqlite";

export type OpsCounterKey =
	| "notificationsEmitted"
	| "notificationsDelivered"
	| "notificationsSuppressed"
	| "worktreeSyncs"
	| "integrationConflicts"
	| "snapshotsCreated"
	| "snapshotsCleaned"
	| "verificationsExpired";

export interface TeamOpsCounters {
	version: 1;
	notificationsEmitted: number;
	notificationsDelivered: number;
	notificationsSuppressed: number;
	worktreeSyncs: number;
	integrationConflicts: number;
	snapshotsCreated: number;
	snapshotsCleaned: number;
	verificationsExpired: number;
	updatedAt: number;
}

const OPS_COUNTER_KEYS: readonly OpsCounterKey[] = [
	"notificationsEmitted",
	"notificationsDelivered",
	"notificationsSuppressed",
	"worktreeSyncs",
	"integrationConflicts",
	"snapshotsCreated",
	"snapshotsCleaned",
	"verificationsExpired",
];

export function emptyOpsCounters(): TeamOpsCounters {
	return {
		version: 1,
		notificationsEmitted: 0,
		notificationsDelivered: 0,
		notificationsSuppressed: 0,
		worktreeSyncs: 0,
		integrationConflicts: 0,
		snapshotsCreated: 0,
		snapshotsCleaned: 0,
		verificationsExpired: 0,
		updatedAt: 0,
	};
}

export function hasAnyOpsCounters(c: TeamOpsCounters | undefined): boolean {
	if (!c) return false;
	for (const key of OPS_COUNTER_KEYS) {
		if (c[key] > 0) return true;
	}
	return false;
}

export function opsCountersFile(paths: Pick<StewardPaths, "root">): string {
	return join(paths.root, OPS_COUNTERS_FILENAME);
}

function opsCountersLockPath(paths: Pick<StewardPaths, "root"> & Partial<Pick<StewardPaths, "locks">>): string {
	return paths.locks ? join(paths.locks, OPS_COUNTERS_LOCK_FILE) : join(paths.root, OPS_COUNTERS_LOCK_FILE);
}

function cleanCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function normalizeOpsCounters(raw: unknown): TeamOpsCounters {
	const base = emptyOpsCounters();
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return base;
	const obj = raw as Record<string, unknown>;
	for (const key of OPS_COUNTER_KEYS) {
		base[key] = cleanCount(obj[key]);
	}
	base.updatedAt = cleanCount(obj.updatedAt);
	return base;
}

/** Read durable team operational counters (read-only, best-effort, never throws). */
export function readOpsCounters(paths: Pick<StewardPaths, "root">): TeamOpsCounters {
	const file = opsCountersFile(paths);
	const text = readRegularFileSync(file);
	if (text === undefined) return emptyOpsCounters();
	try {
		return normalizeOpsCounters(JSON.parse(text));
	} catch {
		return emptyOpsCounters();
	}
}

/** Atomically increment one or more team operational counters (best-effort; never throws or blocks runtime). */
export function incrementOpsCounters(
	paths: Pick<StewardPaths, "root"> & Partial<Pick<StewardPaths, "locks">>,
	deltas: Partial<Record<OpsCounterKey, number>>,
): TeamOpsCounters {
	const positive: Array<[OpsCounterKey, number]> = [];
	for (const key of OPS_COUNTER_KEYS) {
		const d = cleanCount(deltas[key]);
		if (d > 0) positive.push([key, d]);
	}
	if (positive.length === 0) return readOpsCounters(paths);
	const file = opsCountersFile(paths);
	// Never recreate a team directory that has already been wiped/deleted.
	if (!existsSync(paths.root)) return emptyOpsCounters();
	try {
		return withFileLock(opsCountersLockPath(paths), () => {
			const current = readOpsCounters(paths);
			for (const [key, delta] of positive) {
				current[key] += delta;
			}
			current.updatedAt = Date.now();
			try {
				mkdirSync(dirname(file), { recursive: true });
				writeJsonAtomic(file, current);
			} catch {
				// Best-effort counter persistence must never fail callers.
			}
			return current;
		});
	} catch {
		return readOpsCounters(paths);
	}
}
