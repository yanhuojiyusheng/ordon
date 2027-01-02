import { isRole, ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";
import { usageDelta } from "./metrics.js";
import type { TokenTraceRecord } from "./token-trace.js";

/* Cumulative usage and cost snapshot of a single member session. */
export interface UsageSnapshot {
	usage: MemberUsage;
	cost: number;
}

/* Context metadata a task needs in order to write `metrics.jsonl`. */
export interface TaskMetricMeta {
	member: string;
	generation: number;
	role: Role;
	department: string;
	model?: string;
	worktree: boolean;
	startedAt: number;
}

/* Exact usage and cost finally settleable for one task. */
export interface TaskUsageSettlement {
	taskId: string;
	meta: TaskMetricMeta;
	usage: MemberUsage;
	cost: number;
 /* Real active time accumulated across crash/pause segments (ms, downtime windows excluded); undefined while running as one continuous segment. */
	durationMs?: number;
}

interface TaskBucket {
	taskId: string;
	meta: TaskMetricMeta;
	accumulated: UsageSnapshot;
 /* Real active time (ms) accumulated by earlier completed or interrupted segments; when present, timing must be split per segment to exclude downtime windows. */
	priorDurationMs?: number;
 /* Wall-clock start timestamp (ms) of the currently active segment; undefined while suspended or already reported (suspended/reported). */
	segmentStartedAt?: number;
}

interface MemberUsageState {
	member: string;
	generation: number;
	watermark: UsageSnapshot;
	watermarkAt: number;
	active: Map<string, TaskBucket>;
 /* Suspended bucket refilled from `token-trace.jsonl` after a crash restart and not yet restarted (takes no share from other tasks; activated or consumed on continuation or closeout). */
	suspended: Map<string, TaskBucket>;
	reported: Map<string, TaskBucket>;
	lastReportedTaskId?: string;
}

/* Minimal snapshot of `TaskUsageTracker` persisted across pause / `/reload` (stored in `pause.json`). */
export interface TaskUsageTrackerSnapshot {
	version: 1;
	members: Array<{
		member: string;
		generation: number;
		watermark: UsageSnapshot;
		watermarkAt: number;
		active: Array<{ taskId: string; meta: TaskMetricMeta; accumulated: UsageSnapshot; priorDurationMs?: number }>;
		suspended?: Array<{ taskId: string; meta: TaskMetricMeta; accumulated: UsageSnapshot; priorDurationMs?: number }>;
		reported: Array<{ taskId: string; meta: TaskMetricMeta; accumulated: UsageSnapshot; priorDurationMs?: number }>;
		lastReportedTaskId?: string;
	}>;
}

/* Pre-crash consumption and real active duration of one task, aggregated from `token-trace.jsonl`. */
export interface RehydratedTraceTask {
	taskId: string;
	usage: MemberUsage;
	cost: number;
 /* Sum of real active time over the continuous execution segments before the crash (ms, downtime caused by process restarts is skipped automatically). */
	activeDurationMs: number;
 /* Start time (ms) of the earliest valid trace. */
	startedAt: number;
 /* Timestamp (ms) of the most recent valid trace. */
	lastTs: number;
	turns: number;
}

/**
 * Aggregates pre-crash unsettled consumption and active duration per `(member, generation, taskId)` from persisted `token-trace.jsonl` records:
 * - only records with `ts > minTs` count (this excludes earlier rework rounds already settled in `metrics.jsonl`, preventing double counting);
 * - a `sessionId` change or a `kind === "turn"` record whose `turnIndex` wraps / does not increase marks a rack restart, which splits the segments, so
 * each segment's real active time is summed and the crash/downtime window is removed completely.
 */
export function aggregatePreCrashTraceUsage(
	traces: readonly TokenTraceRecord[],
	filter: {
		member: string;
		generation: number;
		taskId: string;
  /* Only records strictly newer than this timestamp count (usually the task's last `finishedAt` written to `metrics.jsonl`). */
		afterTs?: number;
  /* Lower bound for the task creation time (tolerates a little clock jitter and filters out unrelated historic records). */
		createdAt?: number;
	},
): RehydratedTraceTask | undefined {
	const matched: TokenTraceRecord[] = [];
	const lowerBound = filter.createdAt !== undefined && filter.createdAt > 0 ? filter.createdAt - 5_000 : 0;
	const filterMember = filter.member.trim();
	const filterTaskId = filter.taskId.trim();
	for (const rec of traces) {
		if (!rec) continue;
		const memberName = typeof rec.agent?.name === "string" ? rec.agent.name.trim() : "";
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!memberName || memberName !== filterMember || taskId !== filterTaskId) continue;
		if (rec.agent.generation !== undefined && rec.agent.generation !== filter.generation) continue;
		const ts = typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts > 0 ? rec.ts : 0;
		if (!ts) continue;
		if (filter.afterTs !== undefined && ts <= filter.afterTs) continue;
		if (filter.afterTs === undefined && lowerBound > 0 && ts < lowerBound) continue;
		if (!rec.usage) continue;
		const total =
			(rec.usage.total || 0) > 0
				? rec.usage.total
				: (rec.usage.input || 0) + (rec.usage.output || 0) + (rec.usage.cacheRead || 0) + (rec.usage.cacheWrite || 0);
		const cost = typeof rec.usage.cost === "number" && Number.isFinite(rec.usage.cost) && rec.usage.cost > 0 ? rec.usage.cost : 0;
		if (total <= 0 && cost <= 0) continue;
		matched.push(rec);
	}
	if (matched.length === 0) return undefined;

	const usage: MemberUsage = { ...ZERO_USAGE };
	let cost = 0;
	let turns = 0;
	let activeDurationMs = 0;
	let earliestStart = Number.POSITIVE_INFINITY;
	let lastTs = 0;

	let segStart = 0;
	let segEnd = 0;
	let segMinDur = 0;
	let prevSessionId: string | undefined;
	let prevTurnIndex: number | undefined;
	let hasSeg = false;

	const flushSegment = (): void => {
		if (!hasSeg) return;
		activeDurationMs += Math.max(segMinDur, Math.max(0, segEnd - segStart));
		hasSeg = false;
	};

	for (const rec of matched) {
		const u = rec.usage;
		const input = Math.max(0, u.input || 0);
		const output = Math.max(0, u.output || 0);
		const cacheRead = Math.max(0, u.cacheRead || 0);
		const cacheWrite = Math.max(0, u.cacheWrite || 0);
		const total = Math.max(0, (u.total || 0) > 0 ? u.total : input + output + cacheRead + cacheWrite);
		const recCost = typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost > 0 ? u.cost : 0;
		usage.input += input;
		usage.output += output;
		usage.cacheRead += cacheRead;
		usage.cacheWrite += cacheWrite;
		usage.total += total;
		cost += recCost;
		if (rec.kind === "turn") turns += 1;

		const ts = rec.ts;
		const dur = typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs > 0 ? rec.durationMs : 0;
		const turnStart = Math.max(0, ts - dur);
		if (turnStart < earliestStart) earliestStart = turnStart;
		if (ts > lastTs) lastTs = ts;

		const sid = typeof rec.sessionId === "string" && rec.sessionId.trim() ? rec.sessionId.trim() : undefined;
		const isTurn = rec.kind === "turn";
		const turnIdx = isTurn && typeof rec.turnIndex === "number" && Number.isFinite(rec.turnIndex) ? rec.turnIndex : undefined;
		const sessionChanged = Boolean(sid && prevSessionId && sid !== prevSessionId);
		const turnIndexReset = turnIdx !== undefined && prevTurnIndex !== undefined && turnIdx <= prevTurnIndex;

		if (!hasSeg) {
			segStart = turnStart;
			segEnd = ts;
			segMinDur = dur;
			hasSeg = true;
		} else if (sessionChanged || turnIndexReset) {
			flushSegment();
			segStart = turnStart;
			segEnd = ts;
			segMinDur = dur;
			hasSeg = true;
		} else {
			if (turnStart < segStart) segStart = turnStart;
			if (ts > segEnd) segEnd = ts;
			if (dur > segMinDur) segMinDur = dur;
		}
		if (sid) prevSessionId = sid;
		if (turnIdx !== undefined) prevTurnIndex = turnIdx;
	}
	flushSegment();

	return {
		taskId: filter.taskId,
		usage,
		cost,
		activeDurationMs,
		startedAt: Number.isFinite(earliestStart) ? earliestStart : lastTs,
		lastTs,
		turns,
	};
}

function sanitizeUsageSnapshot(raw: unknown): UsageSnapshot {
	const rec = raw && typeof raw === "object" ? (raw as { usage?: Partial<MemberUsage>; cost?: unknown }) : {};
	const u = rec.usage && typeof rec.usage === "object" ? rec.usage : {};
	const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	return {
		usage: {
			input: num(u.input),
			output: num(u.output),
			cacheRead: num(u.cacheRead),
			cacheWrite: num(u.cacheWrite),
			total: num(u.total),
		},
		cost: num(rec.cost),
	};
}

function sanitizeTaskMetricMeta(raw: unknown, fallbackMember: string, fallbackGen: number): TaskMetricMeta | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as Record<string, unknown>;
	const role = isRole(rec.role) ? rec.role : "worker";
	const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt > 0 ? rec.startedAt : Date.now();
	return {
		member: typeof rec.member === "string" && rec.member.trim() ? rec.member.trim() : fallbackMember,
		generation: typeof rec.generation === "number" && Number.isInteger(rec.generation) && rec.generation > 0 ? rec.generation : fallbackGen,
		role,
		department: typeof rec.department === "string" ? rec.department : "",
		...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
		worktree: rec.worktree === true,
		startedAt,
	};
}

function cloneSnapshot(snap: UsageSnapshot): UsageSnapshot {
	return {
		usage: { ...ZERO_USAGE, ...snap.usage },
		cost: Number.isFinite(snap.cost) && snap.cost >= 0 ? snap.cost : 0,
	};
}

function addInto(target: UsageSnapshot, usage: MemberUsage, cost: number): void {
	target.usage.input += usage.input;
	target.usage.output += usage.output;
	target.usage.cacheRead += usage.cacheRead;
	target.usage.cacheWrite += usage.cacheWrite;
	target.usage.total += usage.total;
	target.cost += Math.max(0, cost);
}

function splitInt(total: number, count: number, index: number, offset = 0): number {
	const base = Math.floor(total / count);
	const rem = total % count;
	const pos = (index - offset + count) % count;
	return base + (pos < rem ? 1 : 0);
}

function distributeDelta(buckets: readonly TaskBucket[], deltaUsage: MemberUsage, deltaCost: number): void {
	const n = buckets.length;
	if (n === 0) return;
	let costAssigned = 0;
	// Roll each column's remainder to the next task so rounding extras do not all pile onto the first bucket.
	const outputOffset = deltaUsage.input % n;
	const cacheReadOffset = (outputOffset + (deltaUsage.output % n)) % n;
	const cacheWriteOffset = (cacheReadOffset + (deltaUsage.cacheRead % n)) % n;
	const columnsMatchTotal =
		deltaUsage.total === deltaUsage.input + deltaUsage.output + deltaUsage.cacheRead + deltaUsage.cacheWrite;
	for (let i = 0; i < n; i += 1) {
		const bucket = buckets[i]!;
		const input = splitInt(deltaUsage.input, n, i);
		const output = splitInt(deltaUsage.output, n, i, outputOffset);
		const cacheRead = splitInt(deltaUsage.cacheRead, n, i, cacheReadOffset);
		const cacheWrite = splitInt(deltaUsage.cacheWrite, n, i, cacheWriteOffset);
		const sliceUsage: MemberUsage = {
			input,
			output,
			cacheRead,
			cacheWrite,
			total: columnsMatchTotal ? input + output + cacheRead + cacheWrite : splitInt(deltaUsage.total, n, i),
		};
		const sliceCost = i === n - 1 ? Math.max(0, deltaCost - costAssigned) : Math.max(0, deltaCost / n);
		costAssigned += sliceCost;
		addInto(bucket.accumulated, sliceUsage, sliceCost);
	}
}

function hasUsageValue(snap: UsageSnapshot): boolean {
	return snap.usage.total > 0 || snap.cost > 0;
}

function memberKey(member: string, generation: number): string {
	return `${member}\0${generation}`;
}

/**
 * Per-member-session task metrics accountant (keeps tokens conserved and prevents zeroing in parallel, queued and early-report scenarios).
 *
 * Fixes three kinds of distortion:
 * 1. when a non-writing role (manager/reviewer) mounts several `concurrentTasks` at once,
 * the old implementation sampled only the head task's baseline, so concurrent tasks closed out with 0, the main task absorbed everything, or later tasks lost their accounting;
 * 2. when a concurrent task removed the in-memory `pending` entry early via `deliverReport(done)`, `finishTask` found no baseline and wrote `0`;
 * 3. increments left ownerless when a `worker` ran a `queued` task early or an earlier task closed out early no longer evaporate silently but are
 * collected exactly at the later `report(done)` / `settleDeliveredReport` settlement.
 */
function maxSnapshot(a: UsageSnapshot, b: UsageSnapshot): UsageSnapshot {
	const input = Math.max(a.usage.input, b.usage.input);
	const output = Math.max(a.usage.output, b.usage.output);
	const cacheRead = Math.max(a.usage.cacheRead, b.usage.cacheRead);
	const cacheWrite = Math.max(a.usage.cacheWrite, b.usage.cacheWrite);
	const total = Math.max(a.usage.total, b.usage.total, input + output + cacheRead + cacheWrite);
	return {
		usage: { input, output, cacheRead, cacheWrite, total },
		cost: Math.max(a.cost, b.cost),
	};
}

export class TaskUsageTracker {
	private readonly members = new Map<string, MemberUsageState>();
	private readonly taskToMember = new Map<string, string>();

	private ensureMember(member: string, generation: number, current: UsageSnapshot, now: number): MemberUsageState {
		const key = memberKey(member, generation);
		let state = this.members.get(key);
		if (!state) {
			state = {
				member,
				generation,
				watermark: cloneSnapshot(current),
				watermarkAt: now,
				active: new Map(),
				suspended: new Map(),
				reported: new Map(),
			};
			this.members.set(key, state);
		}
		return state;
	}

 /* Segment active time of the current bucket (numeric only when the bucket carries a cross-crash/pause segment baseline; a single continuous segment returns undefined). */
	private resolveBucketDurationMs(bucket: TaskBucket, now: number): number | undefined {
		if (bucket.priorDurationMs === undefined) return undefined;
		const currentSeg = bucket.segmentStartedAt !== undefined ? Math.max(0, now - bucket.segmentStartedAt) : 0;
		return bucket.priorDurationMs + currentSeg;
	}

 /* Freezes the current active segment into `priorDurationMs` and clears `segmentStartedAt` (used for reporting, suspending or taking a persisted snapshot). */
	private freezeBucketDuration(bucket: TaskBucket, now: number): void {
		if (bucket.segmentStartedAt === undefined) return;
		bucket.priorDurationMs = (bucket.priorDurationMs ?? 0) + Math.max(0, now - bucket.segmentStartedAt);
		bucket.segmentStartedAt = undefined;
	}

	/**
  * Refills the historic consumption and active duration of unsettled tasks from persisted `token-trace.jsonl` after a process crash restart:
  * - an existing bucket for the same task (e.g. restored from `pause.json`) is never overwritten, so nothing is double counted;
  * - `reportedDone === true` lands in `reported` (waiting for `finish_task` closeout), the rest lands in `suspended` (taking no share from other tasks until it joins `active` on continuation or settles at closeout).
	 */
	seedRehydratedTask(
		taskId: string,
		meta: TaskMetricMeta,
		accumulated: UsageSnapshot,
		current: UsageSnapshot,
		options: { priorDurationMs: number; reportedDone?: boolean; now?: number },
	): boolean {
		const now = options.now ?? Date.now();
		if (this.hasUnsettledBucket(meta.member, meta.generation, taskId)) return false;
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		const key = memberKey(meta.member, meta.generation);
		const bucket: TaskBucket = {
			taskId,
			meta: { ...meta },
			accumulated: cloneSnapshot(accumulated),
			priorDurationMs: Math.max(0, options.priorDurationMs),
			segmentStartedAt: undefined,
		};
		if (options.reportedDone) {
			state.reported.set(taskId, bucket);
			state.lastReportedTaskId = taskId;
		} else {
			state.suspended.set(taskId, bucket);
		}
		this.taskToMember.set(taskId, key);
		return true;
	}

	private deltaAboveWatermark(state: MemberUsageState, current: UsageSnapshot): { usage: MemberUsage; cost: number } {
		if (current.usage.total < state.watermark.usage.total && current.cost < state.watermark.cost) {
			return { usage: { ...ZERO_USAGE }, cost: 0 };
		}
		return {
			usage: usageDelta(state.watermark.usage, current.usage),
			cost: Math.max(0, current.cost - state.watermark.cost),
		};
	}

	private syncState(state: MemberUsageState, current: UsageSnapshot, now: number): void {
		if (state.active.size === 0) return;
		const delta = this.deltaAboveWatermark(state, current);
		if (delta.usage.total > 0 || delta.cost > 0) {
			distributeDelta([...state.active.values()], delta.usage, delta.cost);
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
		}
	}

 /* Every member-turn usage absorbed by `absorbUsage` advances the split, so overlapping windows are divided precisely per round. */
	observeUsage(member: string, generation: number, current: UsageSnapshot, now = Date.now()): void {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return;
		if (state.active.size > 0) {
			this.syncState(state, current, now);
			return;
		}
		// After `deliver` / `report(done)` calls `markReportedDone`, the closing turn's final `usage` arrives while
		// `state.active` is empty and `lastReportedTaskId` sits in `state.reported`. Fold it into the reported bucket
		// and advance the watermark right away so neither `unboundTalkUsage` nor `consumeTask` double-counts it.
		if (state.lastReportedTaskId) {
			const rep = state.reported.get(state.lastReportedTaskId);
			if (rep) {
				const delta = this.deltaAboveWatermark(state, current);
				if (delta.usage.total > 0 || delta.cost > 0) {
					addInto(rep.accumulated, delta.usage, delta.cost);
					state.watermark = cloneSnapshot(current);
					state.watermarkAt = now;
				}
			}
		}
	}

	/** Advance the member's cumulative watermark by an already-rehydrated credit without distributing it again to active buckets. */
	advanceWatermark(member: string, generation: number, credit: UsageSnapshot, now = Date.now()): void {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return;
		state.watermark = {
			usage: {
				input: state.watermark.usage.input + credit.usage.input,
				output: state.watermark.usage.output + credit.usage.output,
				cacheRead: state.watermark.usage.cacheRead + credit.usage.cacheRead,
				cacheWrite: state.watermark.usage.cacheWrite + credit.usage.cacheWrite,
				total: state.watermark.usage.total + credit.usage.total,
			},
			cost: state.watermark.cost + credit.cost,
		};
		state.watermarkAt = now;
	}

 /* Whether the member currently has at least one active bucket still sharing the split. */
	hasActiveBuckets(member: string, generation: number): boolean {
		const state = this.members.get(memberKey(member, generation));
		return Boolean(state && state.active.size > 0);
	}

	/** Whether the member has a freshly reported task bucket awaiting turn-end `consumeTask` settlement (absorbs the deliver tail turn). */
	hasReportedTailBucket(member: string, generation: number): boolean {
		const state = this.members.get(memberKey(member, generation));
		return Boolean(state && state.active.size === 0 && state.lastReportedTaskId && state.reported.has(state.lastReportedTaskId));
	}

 /* Flushes the member's current cumulative usage into every active bucket right at a pause/switch boundary, so usage produced before suspension does not stay beyond the watermark. */
	syncMember(member: string, generation: number, current: UsageSnapshot, now = Date.now()): void {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return;
		this.syncState(state, current, now);
	}

	/**
  * Ensures a set of active tasks of the member sits in the sharing set `active` (preserving accumulated usage and `startedAt` of existing buckets):
  * - with other active buckets present, settle the increment up to now first, then join the missing parallel active tasks into the sharing set;
  * - with no active bucket and no own `reported` cache, align the watermark with `current` so historic idle noise is not swallowed.
	 */
	ensureConcurrentActive(
		member: string,
		generation: number,
		tasks: readonly { taskId: string; meta: TaskMetricMeta }[],
		current: UsageSnapshot,
		now = Date.now(),
	): void {
		if (tasks.length === 0) return;
		const state = this.ensureMember(member, generation, current, now);
		const missing = tasks.filter((entry) => !state.active.has(entry.taskId));
		if (missing.length === 0) return;
		if (state.active.size > 0) {
			this.syncState(state, current, now);
		} else if (!missing.some((entry) => state.reported.has(entry.taskId))) {
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		for (const entry of missing) {
			this.bindTask(state, entry.taskId, entry.meta, true, now);
		}
	}

 /* Exports the buckets and watermark snapshot of members awaiting settlement, so paused state survives `/reload` or a restart losslessly. */
	exportSnapshot(now = Date.now()): TaskUsageTrackerSnapshot {
		const members: TaskUsageTrackerSnapshot["members"] = [];
		const serializeBucket = (bucket: TaskBucket) => {
			// Capture the elapsed part of the active segment without mutating the live bucket, so a paused snapshot keeps active time while the live segment keeps running.
			const resolved = this.resolveBucketDurationMs(bucket, now);
			const frozenPrior =
				resolved ?? (bucket.segmentStartedAt !== undefined ? Math.max(0, now - bucket.segmentStartedAt) : undefined);
			return {
				taskId: bucket.taskId,
				meta: { ...bucket.meta },
				accumulated: cloneSnapshot(bucket.accumulated),
				...(frozenPrior !== undefined ? { priorDurationMs: frozenPrior } : {}),
			};
		};
		for (const state of this.members.values()) {
			if (state.active.size === 0 && state.suspended.size === 0 && state.reported.size === 0) continue;
			members.push({
				member: state.member,
				generation: state.generation,
				watermark: cloneSnapshot(state.watermark),
				watermarkAt: state.watermarkAt,
				active: [...state.active.values()].map(serializeBucket),
				...(state.suspended.size > 0 ? { suspended: [...state.suspended.values()].map(serializeBucket) } : {}),
				reported: [...state.reported.values()].map(serializeBucket),
				...(state.lastReportedTaskId ? { lastReportedTaskId: state.lastReportedTaskId } : {}),
			});
		}
		return { version: 1, members };
	}

 /* Restores unsettled sharing buckets from a paused snapshot; existing state of the same member is never overwritten, and settled leftovers can be filtered against the current ledger. */
	importSnapshot(raw: unknown, keepTask?: (taskId: string) => boolean): void {
		if (!raw || typeof raw !== "object") return;
		const snap = raw as { version?: unknown; members?: unknown };
		if (snap.version !== 1 || !Array.isArray(snap.members)) return;
		for (const item of snap.members) {
			if (!item || typeof item !== "object") continue;
			const entry = item as Record<string, unknown>;
			const member = typeof entry.member === "string" ? entry.member.trim() : "";
			const generation = typeof entry.generation === "number" && Number.isInteger(entry.generation) && entry.generation > 0
				? entry.generation
				: 0;
			if (!member || !generation) continue;
			const key = memberKey(member, generation);
			if (this.members.has(key)) continue;
			const active = new Map<string, TaskBucket>();
			const suspended = new Map<string, TaskBucket>();
			const reported = new Map<string, TaskBucket>();
			const loadBuckets = (list: unknown, target: Map<string, TaskBucket>): void => {
				if (!Array.isArray(list)) return;
				for (const rawBucket of list) {
					if (!rawBucket || typeof rawBucket !== "object") continue;
					const b = rawBucket as Record<string, unknown>;
					const taskId = typeof b.taskId === "string" ? b.taskId.trim() : "";
					if (!taskId || (keepTask && !keepTask(taskId))) continue;
					const meta = sanitizeTaskMetricMeta(b.meta, member, generation);
					if (!meta) continue;
					const priorDurationMs =
						typeof b.priorDurationMs === "number" && Number.isFinite(b.priorDurationMs) && b.priorDurationMs >= 0
							? b.priorDurationMs
							: undefined;
					target.set(taskId, {
						taskId,
						meta,
						accumulated: sanitizeUsageSnapshot(b.accumulated),
						...(priorDurationMs !== undefined ? { priorDurationMs } : {}),
					});
					this.taskToMember.set(taskId, key);
				}
			};
			loadBuckets(entry.active, active);
			loadBuckets(entry.suspended, suspended);
			loadBuckets(entry.reported, reported);
			if (active.size === 0 && suspended.size === 0 && reported.size === 0) continue;
			const rawLast = typeof entry.lastReportedTaskId === "string" ? entry.lastReportedTaskId.trim() : "";
			const lastReportedTaskId = rawLast && reported.has(rawLast) ? rawLast : undefined;
			const watermarkAt =
				typeof entry.watermarkAt === "number" && Number.isFinite(entry.watermarkAt) && entry.watermarkAt >= 0
					? entry.watermarkAt
					: Date.now();
			this.members.set(key, {
				member,
				generation,
				watermark: sanitizeUsageSnapshot(entry.watermark),
				watermarkAt,
				active,
				suspended,
				reported,
				...(lastReportedTaskId ? { lastReportedTaskId } : {}),
			});
		}
	}

	/**
  * Activates accounting when a main-queue task enters its `executeTaskBody` execution phase.
  * If the task already accumulated usage via parallel `concurrentTasks` or the crash refill, that usage is kept as-is and its metadata (e.g. worktree) is updated.
	 */
	activatePrimary(taskId: string, meta: TaskMetricMeta, current: UsageSnapshot, now = Date.now()): void {
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		if (state.active.size > 0) {
			this.syncState(state, current, now);
		} else if (!state.reported.has(taskId)) {
   // Before a new task starts alone, with no active task and no own early-report cache, align the watermark monotonically so stop/idle leftovers are not absorbed and a stale snapshot can never regress the watermark.
			state.watermark = maxSnapshot(state.watermark, current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		this.bindTask(state, taskId, meta, false, now);
	}

 /* Activates the parallel split when a non-writing role mounts `concurrentTasks`: settle the exclusive increment of existing tasks up to now first, then join the active set. */
	activateConcurrent(taskId: string, meta: TaskMetricMeta, current: UsageSnapshot, now = Date.now()): void {
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		this.syncState(state, current, now);
		if (state.active.size === 0) {
			state.watermark = maxSnapshot(state.watermark, current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		this.bindTask(state, taskId, meta, false, now);
	}

 /* Restores or creates a bucket when `sendTalk` reactivates a task awaiting review or a new rework. */
	reopenTask(taskId: string, meta: TaskMetricMeta, current: UsageSnapshot, now = Date.now()): void {
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		if (state.active.size > 0) {
			this.syncState(state, current, now);
		} else if (!state.reported.has(taskId)) {
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		this.bindTask(state, taskId, meta, true, now);
	}

	private bindTask(
		state: MemberUsageState,
		taskId: string,
		meta: TaskMetricMeta,
		updateStartedAtOnReopen: boolean,
		now: number,
	): void {
		const key = memberKey(state.member, state.generation);
		const existingActive = state.active.get(taskId);
		if (existingActive) {
			existingActive.meta = {
				...meta,
				startedAt: existingActive.meta.startedAt,
			};
			if (existingActive.segmentStartedAt === undefined) {
				existingActive.segmentStartedAt = now;
			}
			this.taskToMember.set(taskId, key);
			return;
		}
		const existingSuspended = state.suspended.get(taskId);
		if (existingSuspended) {
			state.suspended.delete(taskId);
			existingSuspended.meta = {
				...meta,
				startedAt: Math.min(existingSuspended.meta.startedAt, meta.startedAt),
			};
			existingSuspended.segmentStartedAt = now;
			state.active.set(taskId, existingSuspended);
			this.taskToMember.set(taskId, key);
			return;
		}
		const existingReported = state.reported.get(taskId);
		if (existingReported) {
			state.reported.delete(taskId);
			existingReported.meta = {
				...meta,
				startedAt: updateStartedAtOnReopen ? existingReported.meta.startedAt : meta.startedAt,
			};
			existingReported.segmentStartedAt = now;
			state.active.set(taskId, existingReported);
			if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
			this.taskToMember.set(taskId, key);
			return;
		}
		state.active.set(taskId, {
			taskId,
			meta: { ...meta },
			accumulated: { usage: { ...ZERO_USAGE }, cost: 0 },
			segmentStartedAt: now,
		});
		this.taskToMember.set(taskId, key);
	}

	/**
  * Called when a member reports via `report(kind="done")`:
  * - if the task is in `active`, record the increment into the current active set first, then move the task into `reported` so it stops sharing later consumption of still-running tasks;
  * - if the task was queued in `queued` (not in `active`), capture any unaccounted usage above the watermark immediately, avoiding a later early exit that would write 0.
	 */
	markReportedDone(
		member: string,
		generation: number,
		taskId: string,
		fallbackMeta: TaskMetricMeta,
		current: UsageSnapshot,
		now = Date.now(),
	): void {
		const state = this.ensureMember(member, generation, current, now);
		const key = memberKey(member, generation);
		if (state.active.has(taskId)) {
			this.syncState(state, current, now);
			const entry = state.active.get(taskId)!;
			this.freezeBucketDuration(entry, now);
			state.active.delete(taskId);
			state.reported.set(taskId, entry);
			state.lastReportedTaskId = taskId;
			this.taskToMember.set(taskId, key);
			return;
		}
		const suspendedEntry = state.suspended.get(taskId);
		if (suspendedEntry) {
			state.suspended.delete(taskId);
			const delta = this.deltaAboveWatermark(state, current);
			if (delta.usage.total > 0 || delta.cost > 0) {
				if (state.active.size === 0) {
					addInto(suspendedEntry.accumulated, delta.usage, delta.cost);
				} else {
					distributeDelta([...state.active.values(), suspendedEntry], delta.usage, delta.cost);
				}
				state.watermark = cloneSnapshot(current);
				state.watermarkAt = now;
			}
			state.reported.set(taskId, suspendedEntry);
			state.lastReportedTaskId = taskId;
			this.taskToMember.set(taskId, key);
			return;
		}
		const alreadyReported = state.reported.get(taskId);
		if (alreadyReported) {
			if (state.active.size === 0 && state.lastReportedTaskId === taskId) {
				const delta = this.deltaAboveWatermark(state, current);
				if (delta.usage.total > 0 || delta.cost > 0) {
					addInto(alreadyReported.accumulated, delta.usage, delta.cost);
					state.watermark = cloneSnapshot(current);
					state.watermarkAt = now;
				}
			}
			return;
		}
  // A queued task was executed and reported by the member before it ever entered executeTaskBody.
		const delta = this.deltaAboveWatermark(state, current);
		if (delta.usage.total <= 0 && delta.cost <= 0) return;

		if (state.active.size === 0) {
			const clampedStart = Math.min(now, Math.max(fallbackMeta.startedAt, state.watermarkAt || fallbackMeta.startedAt));
			state.reported.set(taskId, {
				taskId,
				meta: { ...fallbackMeta, startedAt: clampedStart },
				accumulated: { usage: delta.usage, cost: delta.cost },
			});
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
			state.lastReportedTaskId = taskId;
			this.taskToMember.set(taskId, key);
			return;
		}
		const transient: TaskBucket = {
			taskId,
			meta: { ...fallbackMeta },
			accumulated: { usage: { ...ZERO_USAGE }, cost: 0 },
		};
		distributeDelta([...state.active.values(), transient], delta.usage, delta.cost);
		state.watermark = cloneSnapshot(current);
		state.watermarkAt = now;
		if (hasUsageValue(transient.accumulated)) {
			state.reported.set(taskId, transient);
			state.lastReportedTaskId = taskId;
			this.taskToMember.set(taskId, key);
		}
	}

 /* Reassign the owning department of unsettled usage buckets in place after a member moves department: meta is a snapshot taken at activation, so without migration the consumption lands on the old department at closeout. */
	reassignDepartment(member: string, department: string): void {
		for (const state of this.members.values()) {
			if (state.member !== member) continue;
			for (const bucket of [...state.active.values(), ...state.suspended.values(), ...state.reported.values()]) {
				bucket.meta = { ...bucket.meta, department };
			}
		}
	}

 /* Whether a task still holds a usage bucket awaiting settlement (or reported early / refilled after a crash and pending accounting). */
	hasUnsettledBucket(member: string, generation: number, taskId: string): boolean {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return false;
		return state.active.has(taskId) || state.suspended.has(taskId) || state.reported.has(taskId);
	}

 /* Computes the usage awaiting settlement for that task right now (including the exclusive tail increment) without detaching the bucket, for the atomic in-lock persist decision. */
	peekTask(member: string, generation: number, taskId: string, current: UsageSnapshot, now = Date.now()): TaskUsageSettlement | undefined {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return undefined;
		this.syncState(state, current, now);
		const active = state.active.get(taskId);
		if (active) {
			const durationMs = this.resolveBucketDurationMs(active, now);
			return {
				taskId,
				meta: { ...active.meta },
				usage: { ...active.accumulated.usage },
				cost: active.accumulated.cost,
				...(durationMs !== undefined ? { durationMs } : {}),
			};
		}
		const suspended = state.suspended.get(taskId);
		if (suspended) {
			const durationMs = this.resolveBucketDurationMs(suspended, now);
			return {
				taskId,
				meta: { ...suspended.meta },
				usage: { ...suspended.accumulated.usage },
				cost: suspended.accumulated.cost,
				...(durationMs !== undefined ? { durationMs } : {}),
			};
		}
		const rep = state.reported.get(taskId);
		if (!rep) return undefined;
		const totalSnap = cloneSnapshot(rep.accumulated);
		if (state.active.size === 0 && state.lastReportedTaskId === taskId) {
			const extra = this.deltaAboveWatermark(state, current);
			if (extra.usage.total > 0 || extra.cost > 0) {
				addInto(totalSnap, extra.usage, extra.cost);
			}
		}
		const durationMs = this.resolveBucketDurationMs(rep, now);
		return {
			taskId,
			meta: { ...rep.meta },
			usage: totalSnap.usage,
			cost: totalSnap.cost,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

 /* Settles and detaches the task bucket, returning the exact increment to write to `metrics.jsonl`; undefined when no bucket exists. */
	consumeTask(
		member: string,
		generation: number,
		taskId: string,
		current: UsageSnapshot,
		now = Date.now(),
	): TaskUsageSettlement | undefined {
		const state = this.findStateForTask(member, generation, taskId);
		if (!state) return undefined;
		this.syncState(state, current, now);

		const active = state.active.get(taskId);
		if (active) {
			state.active.delete(taskId);
			if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
				this.taskToMember.delete(taskId);
			}
			const durationMs = this.resolveBucketDurationMs(active, now);
			return {
				taskId,
				meta: { ...active.meta },
				usage: { ...active.accumulated.usage },
				cost: active.accumulated.cost,
				...(durationMs !== undefined ? { durationMs } : {}),
			};
		}
		const suspended = state.suspended.get(taskId);
		if (suspended) {
			state.suspended.delete(taskId);
			if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
				this.taskToMember.delete(taskId);
			}
			const durationMs = this.resolveBucketDurationMs(suspended, now);
			return {
				taskId,
				meta: { ...suspended.meta },
				usage: { ...suspended.accumulated.usage },
				cost: suspended.accumulated.cost,
				...(durationMs !== undefined ? { durationMs } : {}),
			};
		}
		const rep = state.reported.get(taskId);
		if (!rep) return undefined;
		state.reported.delete(taskId);
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
		if (state.active.size === 0 && state.lastReportedTaskId === taskId) {
			const extra = this.deltaAboveWatermark(state, current);
			if (extra.usage.total > 0 || extra.cost > 0) {
				addInto(rep.accumulated, extra.usage, extra.cost);
				state.watermark = cloneSnapshot(current);
				state.watermarkAt = now;
			}
		}
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		const durationMs = this.resolveBucketDurationMs(rep, now);
		return {
			taskId,
			meta: { ...rep.meta },
			usage: { ...rep.accumulated.usage },
			cost: rep.accumulated.cost,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

	/**
  * Before stop/fire cleanup, settles only **reported** (`reported`) buckets and returns the usage to write as the task's `done` metric.
	 *
  * Such tasks already lost their ledger row and will never reach `finish_task`, while `settleDeliveredReport` gates on "the row is still
  * `reportedDone`", so without a row it can only exit early - unless this bucket is consumed first, this round of usage evaporates together with `cancelTask`.
  * Only `reported` counts: work still in `active` has not reported and must not be booked as done here.
  *
  * Mirrors `consumeTask`'s reported branch: the increment still beyond the watermark is synced first and, when no other active bucket shares it,
  * added to this bucket, so usage the member produced after `report(kind="done")` (e.g. the closing turn) is booked instead of dropped here.
	 */
	consumeReportedTask(
		member: string,
		generation: number,
		taskId: string,
		current: UsageSnapshot,
		now = Date.now(),
	): TaskUsageSettlement | undefined {
		const state = this.findStateForTask(member, generation, taskId);
		if (!state) return undefined;
		this.syncState(state, current, now);
		const rep = state.reported.get(taskId);
		if (!rep) return undefined;
		state.reported.delete(taskId);
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
		if (state.active.size === 0 && state.lastReportedTaskId === taskId) {
			const extra = this.deltaAboveWatermark(state, current);
			if (extra.usage.total > 0 || extra.cost > 0) {
				addInto(rep.accumulated, extra.usage, extra.cost);
				state.watermark = cloneSnapshot(current);
				state.watermarkAt = now;
			}
		}
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		const durationMs = this.resolveBucketDurationMs(rep, now);
		return {
			taskId,
			meta: { ...rep.meta },
			usage: { ...rep.accumulated.usage },
			cost: rep.accumulated.cost,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

 /* Consume only when a non-zero unsettled increment exists (used by `settleDeliveredReport` to book real execution usage without inventing 0-token phantom metrics). */
	consumeIfNonZero(
		member: string,
		generation: number,
		taskId: string,
		current: UsageSnapshot,
		now = Date.now(),
	): TaskUsageSettlement | undefined {
		const peeked = this.peekTask(member, generation, taskId, current, now);
		if (!peeked || !hasUsageValue({ usage: peeked.usage, cost: peeked.cost })) return undefined;
		return this.consumeTask(member, generation, taskId, current, now);
	}

 /* Settles the watermark and detaches the bucket when a task is cancelled / stopped via `/ordon stop` / cleaned up on leave, so surviving tasks do not inherit its share. */
	cancelTask(member: string, generation: number, taskId: string, current: UsageSnapshot, now = Date.now()): void {
		const state = this.findStateForTask(member, generation, taskId);
		if (!state) return;
		this.syncState(state, current, now);
		state.active.delete(taskId);
		state.suspended.delete(taskId);
		state.reported.delete(taskId);
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
	}

	private findStateForTask(member: string, generation: number, taskId: string): MemberUsageState | undefined {
		const direct = this.members.get(memberKey(member, generation));
		if (direct && (direct.active.has(taskId) || direct.suspended.has(taskId) || direct.reported.has(taskId))) return direct;
		const mappedKey = this.taskToMember.get(taskId);
		return mappedKey ? this.members.get(mappedKey) : undefined;
	}
}
