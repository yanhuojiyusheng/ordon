/**
 * Boss delivery buffering, durable owner-file persistence (`boss-buffer.json` / `boss-buffer.owner-<sessionId>.json`),
 * reload replay queue, stale-file cleanup, and steer-vs-followUp flush orchestration.
 */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withStateLock } from "../../project/lock.js";
import { bossBufferFile, bossBufferOwnerFile, type StewardPaths } from "../../project/paths.js";
import { writeJsonAtomic } from "../../team/team.js";
import type { FollowUpBatcher, FollowUpPruneResult, QueuedFollowUp, SteerBatcher } from "../followup-batch.js";
import { messageFrom, type StewardRuntimeOptions } from "../runtime-types.js";
import { readRegularFileSync } from "../safe-read-file.js";
import type { NotificationGuard, WaitBarrierManager, WaitEventType } from "../wait-barrier.js";

/** Expiry threshold for the session-owned Boss buffer files (`boss-buffer.owner-*.json`): 7 days without an update counts as leftover from an abandoned session. */
export const DEFAULT_STALE_OWNER_BUFFER_MS = 7 * 24 * 60 * 60 * 1000;
const BOSS_OWNER_BUFFER_RE = /^boss-buffer\.owner-.+\.json$/;

/**
 * Sweep `boss-buffer.owner-*.json` left behind by long-abandoned sessions:
 * - skip this active session's own owner file (`keepSessionId`), the shared `boss-buffer.json`, and non-regular files (directories/symlinks);
 * - delete only when both the file's `mtimeMs` and (if readable) the JSON's `updatedAt` exceed `maxAgeMs`, after a second check inside the non-blocking `state` lock;
 * - when the lock is busy or the filesystem throws, skip conservatively: normal foreground operation is unaffected.
 */
export function sweepStaleBossOwnerBuffers(
	paths: Pick<StewardPaths, "root" | "locks">,
	options: { keepSessionId?: string; maxAgeMs?: number; now?: number } = {},
): string[] {
	if (!existsSync(paths.root)) return [];
	const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_STALE_OWNER_BUFFER_MS);
	const now = options.now ?? Date.now();
	const keepFile = options.keepSessionId ? bossBufferOwnerFile(paths, options.keepSessionId) : undefined;
	let names: string[];
	try {
		names = readdirSync(paths.root);
	} catch {
		return [];
	}
	const isStaleOwnerBuffer = (file: string): boolean => {
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(file);
		} catch {
			return false;
		}
		if (!st.isFile() || st.isSymbolicLink()) return false;
		if (now - st.mtimeMs < maxAgeMs) return false;
		try {
			const text = readRegularFileSync(file);
			if (text !== undefined) {
				const parsed = JSON.parse(text) as { updatedAt?: unknown };
				if (typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) && now - parsed.updatedAt < maxAgeMs) {
					return false;
				}
			}
		} catch {
			// Corrupted and mtime past the threshold: cleanup by mtime is allowed.
		}
		return true;
	};
	const candidates: string[] = [];
	for (const name of names) {
		if (!BOSS_OWNER_BUFFER_RE.test(name)) continue;
		const file = join(paths.root, name);
		if (keepFile && file === keepFile) continue;
		if (isStaleOwnerBuffer(file)) candidates.push(file);
	}
	if (candidates.length === 0) return [];
	const removed: string[] = [];
	try {
		withStateLock(
			paths,
			() => {
				for (const file of candidates) {
					if (!isStaleOwnerBuffer(file)) continue;
					try {
						rmSync(file, { force: true });
						removed.push(file);
					} catch {
						// A single failed deletion is skipped.
					}
				}
			},
			{ timeoutMs: 0 },
		);
	} catch {
		// State lock is busy: skip this round and leave it to the next sweep.
	}
	return removed;
}

export interface BossAnnounceOptions {
	taskId?: string;
	settlesTask?: boolean;
	deferrable?: boolean;
	bypassCoalesce?: boolean;
	receiptVersion?: number;
	guard?: NotificationGuard;
	eventType?: WaitEventType;
}

export interface BossDeliveryBufferHost {
	readonly paths: StewardPaths;
	readonly options: Pick<StewardRuntimeOptions, "sessionId" | "deliverToBoss">;
	readonly waitBarriers: WaitBarrierManager;
	readonly followUpBatcher: FollowUpBatcher;
	readonly steerBatcher: SteerBatcher;

	isBossBarrierPreservedForReload(): boolean;
	cancelBossIdleCoalesce(): void;
	announceViaDelivery(text: string, urgent: boolean, opts?: BossAnnounceOptions): boolean;
	flushFollowUpsViaDelivery(owner: string): boolean;
	flushSteersViaDelivery(owner: string): boolean;
}

export class BossDeliveryBuffer {
	private readonly host: BossDeliveryBufferHost;
	/**
	 * Boss follow-ups carried back by reload and not yet delivered.
	 *
	 * Deliberately **not** sharing the queue with the regular buffer: the regular queue's existing contract is that `flush` merges deliveries, whereas replay
	 * entries must leave the queue right when the session is rebuilt; mixing them would make regular entries delivered one by one, and re-flushed after a failed backfill.
	 */
	private replayedBoss: QueuedFollowUp[] = [];

	constructor(host: BossDeliveryBufferHost) {
		this.host = host;
	}

	/** Persistence target for the Boss undelivered buffer: with a stable sessionId use the session-owned file (only the original session can replay it), otherwise fall back to the team-wide file (compatible with ad-hoc foreground and historical records). */
	bossBufferStoreFile(): string {
		const sessionId = this.host.options.sessionId;
		return sessionId ? bossBufferOwnerFile(this.host.paths, sessionId) : bossBufferFile(this.host.paths);
	}

	/** Under the state lock, deduplicate and append Boss's undelivered entries to the given buffer file (each entry gets a stable `persistedId`). */
	writeBossBufferLocked(file: string, items: QueuedFollowUp[]): number {
		if (items.length === 0) return 0;
		return withStateLock(this.host.paths, () => {
			let existing: QueuedFollowUp[] = [];
			const text = readRegularFileSync(file);
			if (text !== undefined) {
				try {
					const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
					if (parsed?.version === 1 && Array.isArray(parsed.items)) {
						existing = parsed.items.filter((i) => i && typeof i.text === "string" && i.text.trim().length > 0);
					}
				} catch {
					existing = [];
				}
			}
			const existingIds = new Set<string>();
			for (const entry of existing) {
				if (!entry.persistedId) entry.persistedId = randomUUID();
				existingIds.add(entry.persistedId);
			}
			let added = 0;
			for (const item of items) {
				if (!item.persistedId) item.persistedId = randomUUID();
				if (existingIds.has(item.persistedId)) continue;
				existingIds.add(item.persistedId);
				existing.push({ ...item });
				added++;
			}
			writeJsonAtomic(file, { version: 1, items: existing, updatedAt: Date.now() });
			return added;
		});
	}

	/** Persist a batch of Boss items straight into this session's store file (used when pausing active Boss wait barriers). */
	persistItemsToStore(items: QueuedFollowUp[]): number {
		return this.writeBossBufferLocked(this.bossBufferStoreFile(), items);
	}

	/** On a non-reload shutdown or team switch: with a stable sessionId persist to the original session's file (same protocol, only the owning file differs), replayed only when the original session matches; an ad-hoc foreground falls back to the team-wide file. */
	persistBossBuffer(): number {
		const items = this.takeBossBuffer();
		if (items.length === 0) return 0;
		try {
			this.writeBossBufferLocked(this.bossBufferStoreFile(), items);
			return items.length;
		} catch {
			// When persistence fails, put it back into memory instead of swallowing the message.
			this.restoreBossBuffer(items);
			return 0;
		}
	}

	/**
	 * Load the previously persisted boss undelivered buffer at startup or when switching back to a team.
	 *
	 * The shared `boss-buffer.json` keeps its old semantics (any session's cold start may load it, for historical compatibility);
	 * the session-owned `boss-buffer.owner-<sessionId>.json` is only read when the original session constructs, a wrong session cannot see it.
	 * Deliberately nothing is deleted during construction: if the process crashes before delivery the on-disk buffer stays intact;
	 * entries are removed atomically by `persistedId` through `acknowledgePersistedBossBuffer` only after `flushFollowUps("boss")` really delivered them.
	 */
	hydratePersistedBossBuffer(): void {
		const files = [bossBufferFile(this.host.paths)];
		const sessionId = this.host.options.sessionId;
		if (sessionId) files.push(bossBufferOwnerFile(this.host.paths, sessionId));
		for (const file of files) {
			const loaded = this.readBossBufferFile(file);
			if (loaded.length > 0) this.restoreBossBuffer(loaded);
		}
	}

	/** Read one boss buffer file (missing/corrupted returns empty), fill in old entries that lack `persistedId` and write it back. */
	private readBossBufferFile(file: string): QueuedFollowUp[] {
		try {
			return withStateLock(this.host.paths, () => {
				const text = readRegularFileSync(file);
				if (text === undefined) return [] as QueuedFollowUp[];
				const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
				if (parsed?.version !== 1 || !Array.isArray(parsed.items) || parsed.items.length === 0) {
					return [] as QueuedFollowUp[];
				}
				const valid = parsed.items.filter((i) => i && typeof i.text === "string" && i.text.trim().length > 0);
				let needsIdUpgrade = false;
				for (const item of valid) {
					if (!item.persistedId) {
						item.persistedId = randomUUID();
						needsIdUpgrade = true;
					}
				}
				if (needsIdUpgrade) {
					writeJsonAtomic(file, { version: 1, items: valid, updatedAt: Date.now() });
				}
				return valid;
			});
		} catch {
			// A corrupted buffer file does not block startup.
			return [];
		}
	}

	/** After successful delivery to Boss, remove exactly the delivered entries by `persistedId` from the shared file and this session's owned file inside the state lock (concurrently appended undelivered entries are kept). */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void {
		const ackIds = new Set<string>();
		const collectIds = (list: readonly QueuedFollowUp[]): void => {
			for (const item of list) {
				if (item.persistedId) ackIds.add(item.persistedId);
				if (item.mergedItems?.length) collectIds(item.mergedItems);
			}
		};
		collectIds(items);
		if (ackIds.size === 0) return;
		const files = [bossBufferFile(this.host.paths)];
		const sessionId = this.host.options.sessionId;
		if (sessionId) files.push(bossBufferOwnerFile(this.host.paths, sessionId));
		for (const file of files) this.prunePersistedBossBuffer(file, ackIds);
	}

	/** Remove delivered entries by `persistedId` from one buffer file; an emptied file is deleted, concurrently appended undelivered entries are kept. */
	private prunePersistedBossBuffer(file: string, ackIds: ReadonlySet<string>): void {
		try {
			withStateLock(this.host.paths, () => {
				const text = readRegularFileSync(file);
				if (text === undefined) return;
				const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
				if (parsed?.version !== 1 || !Array.isArray(parsed.items)) {
					rmSync(file, { force: true });
					return;
				}
				const remaining = parsed.items.filter((i) => !(i?.persistedId && ackIds.has(i.persistedId)));
				if (remaining.length === 0) {
					// Emptied means deleted: the shared file and the owned file share the same semantics, so the original session does not load it next time.
					rmSync(file, { force: true });
				} else {
					writeJsonAtomic(file, { version: 1, items: remaining, updatedAt: Date.now() });
				}
			});
		} catch {
			// Cleanup failure does not affect messages already delivered.
		}
	}

	/** Take the barriers' collected receipts before pausing or shutting down, reusing the Boss replay queue's identity and acknowledgement mechanism. */
	drainBossBarrierBuffer(): QueuedFollowUp[] {
		const released = this.host.waitBarriers.release("boss", "interrupted");
		return (released?.collected ?? []).map((item) => ({
			text: item.text,
			kind: "receipt",
			from: item.from,
			...(item.taskId ? { taskId: item.taskId } : {}),
			// The versioned marker must survive a queue switch / orderly stop: a version-less projection made the flush clear nothing and a restart double it.
			...(item.receiptVersion === undefined ? {} : { receiptVersion: item.receiptVersion }),
			...(item.department === undefined ? {} : { department: item.department }),
			...(item.guard ? { guard: item.guard } : {}),
			persistedId: randomUUID(),
		}));
	}

	/** Take Boss's raw undelivered entries for reload handover or shutdown persistence. The existing replay queue takes priority. */
	takeBossBuffer(options?: { keepBarrier?: boolean }): QueuedFollowUp[] {
		this.host.cancelBossIdleCoalesce();
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		const keepBarrier = options?.keepBarrier === true || this.host.isBossBarrierPreservedForReload();
		return [
			...replayed,
			...(keepBarrier ? [] : this.drainBossBarrierBuffer()),
			...this.host.steerBatcher.take("boss"),
			...this.host.followUpBatcher.take("boss"),
		];
	}

	/** Put entries brought back by reload handoff or a persisted buffer into the replay queue (deduplicated by `persistedId`, order preserved), waiting for the single delivery after the session is rebuilt. */
	restoreBossBuffer(items: readonly QueuedFollowUp[]): void {
		const seenIds = new Set<string>();
		for (const existing of this.replayedBoss) {
			if (existing.persistedId) seenIds.add(existing.persistedId);
		}
		for (const item of items) {
			if (item.persistedId && seenIds.has(item.persistedId)) continue;
			if (item.persistedId) seenIds.add(item.persistedId);
			this.replayedBoss.push(item);
		}
	}

	/** Take and refill of the replay queue; delivery semantics are handled uniformly in `DeliveryController.flushFollowUps`. */
	takeReplayedBoss(): QueuedFollowUp[] {
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		return replayed;
	}

	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void {
		this.restoreBossBuffer(items);
	}

	/** Read-only view of the replay queue (replay dedupe must see copies that already sit there). */
	peekReplayedBoss(): readonly QueuedFollowUp[] {
		return this.replayedBoss;
	}

	/** Transform or evict items from the Boss replay queue and return dropped items. */
	pruneReplayedBoss(transform: (item: QueuedFollowUp) => FollowUpPruneResult): QueuedFollowUp[] {
		if (this.replayedBoss.length === 0) return [];
		const kept: QueuedFollowUp[] = [];
		const dropped: QueuedFollowUp[] = [];
		for (const item of this.replayedBoss) {
			const res = transform(item);
			if (res.keep) kept.push(res.keep);
			if (res.dropped.length > 0) dropped.push(...res.dropped);
		}
		this.replayedBoss = kept;
		return dropped;
	}

	/** One replay delivery after the session is rebuilt: the same semantics as a regular flush (merge, backfill on failure, clear on success). */
	flushReplayedBoss(): boolean {
		return this.flushFollowUps("boss");
	}

	/** Whether Boss currently has any buffered steer, followUp, or replay entries awaiting flush. */
	hasBufferedBossDeliveries(): boolean {
		return this.host.steerBatcher.has("boss") || this.host.followUpBatcher.has("boss") || this.replayedBoss.length > 0;
	}

	async forwardToBoss(text: string): Promise<void> {
		this.host.options.deliverToBoss(messageFrom("user", text), "steer");
	}

	announceToBoss(text: string, urgent = false, opts?: BossAnnounceOptions): boolean {
		return this.host.announceViaDelivery(text, urgent, opts);
	}

	flushFollowUps(owner: string): boolean {
		return this.host.flushFollowUpsViaDelivery(owner);
	}

	flushSteers(owner: string): boolean {
		return this.host.flushSteersViaDelivery(owner);
	}
}
