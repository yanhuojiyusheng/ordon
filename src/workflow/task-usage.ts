import { ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";
import { usageDelta } from "./metrics.js";
import type { TokenTraceRecord } from "./token-trace.js";

/** 单次成员会话累计用量与费用快照。 */
export interface UsageSnapshot {
	usage: MemberUsage;
	cost: number;
}

/** 任务写入 `metrics.jsonl` 所需的上下文元数据。 */
export interface TaskMetricMeta {
	member: string;
	generation: number;
	role: Role;
	department: string;
	model?: string;
	worktree: boolean;
	startedAt: number;
}

/** 单任务最终可结算的精确用量与费用。 */
export interface TaskUsageSettlement {
	taskId: string;
	meta: TaskMetricMeta;
	usage: MemberUsage;
	cost: number;
	/** 跨崩溃/暂停分段累计的真实活跃耗时（ms，剔除停机空窗）；单段连续执行时为 undefined。 */
	durationMs?: number;
}

interface TaskBucket {
	taskId: string;
	meta: TaskMetricMeta;
	accumulated: UsageSnapshot;
	/** 先前已完成或中断执行段累计的真实活跃耗时（ms）；存在时表示需按分段计时剔除停机空窗。 */
	priorDurationMs?: number;
	/** 当前活跃执行段的 wall-clock 起算时间戳（ms）；挂起/已交卷（suspended/reported）时为 undefined。 */
	segmentStartedAt?: number;
}

interface MemberUsageState {
	member: string;
	generation: number;
	watermark: UsageSnapshot;
	watermarkAt: number;
	active: Map<string, TaskBucket>;
	/** 崩溃重启后从 `token-trace.jsonl` 回填、尚未重新起跑的挂起桶（不参与其他任务的分摊，待续跑或结单时激活/消费）。 */
	suspended: Map<string, TaskBucket>;
	reported: Map<string, TaskBucket>;
	lastReportedTaskId?: string;
}

/** `TaskUsageTracker` 跨 pause / `/reload` 持久化的最小快照（存入 `pause.json`）。 */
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

/** 从 `token-trace.jsonl` 聚合出的单任务崩溃前消耗与真实活跃时长。 */
export interface RehydratedTraceTask {
	taskId: string;
	usage: MemberUsage;
	cost: number;
	/** 崩溃前各连续执行段的真实活跃耗时总和（ms，自动跳过进程重启引起的停机空窗）。 */
	activeDurationMs: number;
	/** 最早一条有效 trace 的起算时间（ms）。 */
	startedAt: number;
	/** 最近一条有效 trace 的时间戳（ms）。 */
	lastTs: number;
	turns: number;
}

/**
 * 从落盘的 `token-trace.jsonl` 记录中按 `(member, generation, taskId)` 聚合崩溃前未结算消耗与活跃时长：
 * - 仅纳入 `ts > minTs` 的记录（用于排除 `metrics.jsonl` 中已结清的早期返工轮次，防双计）；
 * - 遇到 `sessionId` 变化或 `kind === "turn"` 的 `turnIndex` 回绕/不增（rack 重启标志）即切分执行段，
 *   逐段累加真实活跃耗时，从而彻底剔除跨崩溃/停机空窗。
 */
export function aggregatePreCrashTraceUsage(
	traces: readonly TokenTraceRecord[],
	filter: {
		member: string;
		generation: number;
		taskId: string;
		/** 严格大于该时间戳才计入（通常是 `metrics.jsonl` 里该任务最后一次落盘的 `finishedAt`）。 */
		afterTs?: number;
		/** 任务创建时间下界（容忍少量时钟抖动，过滤无关历史记录）。 */
		createdAt?: number;
	},
): RehydratedTraceTask | undefined {
	const matched: TokenTraceRecord[] = [];
	const lowerBound = filter.createdAt !== undefined && filter.createdAt > 0 ? filter.createdAt - 5_000 : 0;
	for (const rec of traces) {
		if (!rec || rec.agent?.name !== filter.member || rec.taskId !== filter.taskId) continue;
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

const VALID_ROLES = new Set<Role>(["boss", "manager", "worker", "reviewer", "planner"]);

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
	const role = typeof rec.role === "string" && VALID_ROLES.has(rec.role as Role) ? (rec.role as Role) : "worker";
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

function splitInt(total: number, count: number, index: number): number {
	const base = Math.floor(total / count);
	const rem = total % count;
	return base + (index < rem ? 1 : 0);
}

function distributeDelta(buckets: readonly TaskBucket[], deltaUsage: MemberUsage, deltaCost: number): void {
	const n = buckets.length;
	if (n === 0) return;
	let costAssigned = 0;
	for (let i = 0; i < n; i += 1) {
		const bucket = buckets[i]!;
		const sliceUsage: MemberUsage = {
			input: splitInt(deltaUsage.input, n, i),
			output: splitInt(deltaUsage.output, n, i),
			cacheRead: splitInt(deltaUsage.cacheRead, n, i),
			cacheWrite: splitInt(deltaUsage.cacheWrite, n, i),
			total: splitInt(deltaUsage.total, n, i),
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
 * 成员会话级的任务指标记账器（保证并行/排队/提前交卷场景下的 Token 守恒与防归零）。
 *
 * 解决三类失真：
 * 1. 非写角色（manager/reviewer/planner）并行挂载多个 `concurrentTasks` 时，
 *    旧实现只有队首任务采样基线，导致并发任务结单记 0、主单吸走全部或后续丢账；
 * 2. 并发任务在 `deliverReport(done)` 提前删除内存 `pending` 后，`finishTask` 取不到基线而写 `0`；
 * 3. `worker` 提前偷跑 `queued` 工单或前单提前结单后产生无主增量，不再无声蒸发，
 *    在后续 `report(done)` / `settleDeliveredReport` 结算时精确归集。
 */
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

	/** 结算桶当前的分段活跃耗时（仅当桶具备跨崩溃/暂停分段基准时返回数值，单段执行返回 undefined）。 */
	private resolveBucketDurationMs(bucket: TaskBucket, now: number): number | undefined {
		if (bucket.priorDurationMs === undefined) return undefined;
		const currentSeg = bucket.segmentStartedAt !== undefined ? Math.max(0, now - bucket.segmentStartedAt) : 0;
		return bucket.priorDurationMs + currentSeg;
	}

	/** 冻结桶当前活跃段耗时进 `priorDurationMs` 并清空 `segmentStartedAt`（用于交卷、挂起或持久化快照）。 */
	private freezeBucketDuration(bucket: TaskBucket, now: number): void {
		if (bucket.priorDurationMs === undefined) return;
		if (bucket.segmentStartedAt !== undefined) {
			bucket.priorDurationMs += Math.max(0, now - bucket.segmentStartedAt);
			bucket.segmentStartedAt = undefined;
		}
	}

	/**
	 * 进程崩溃重启后从落盘 `token-trace.jsonl` 回填未结算工单的历史消耗与活跃耗时：
	 * - 已存在同任务桶（如经 `pause.json` 恢复）时不覆盖，绝不双计；
	 * - `reportedDone === true` 落入 `reported`（等待 `finish_task` 结单），其余落入 `suspended`（不抢占其他任务的分摊，待续跑时并入 `active` 或结单时直接结算）。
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

	/** `absorbUsage` 每次收到成员回合用量时推进分摊，保证重叠窗口起止切分精准到单轮。 */
	observeUsage(member: string, generation: number, current: UsageSnapshot, now = Date.now()): void {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return;
		this.syncState(state, current, now);
	}

	/** 成员当前是否存在至少一个仍在分摊中的活跃桶。 */
	hasActiveBuckets(member: string, generation: number): boolean {
		const state = this.members.get(memberKey(member, generation));
		return Boolean(state && state.active.size > 0);
	}

	/** 在暂停/切换等边界立即把成员当前累计用量刷入所有活跃桶，避免挂起前已产生的消耗滞留水位线外。 */
	syncMember(member: string, generation: number, current: UsageSnapshot, now = Date.now()): void {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return;
		this.syncState(state, current, now);
	}

	/**
	 * 确保成员的一组活跃工单同时处于分摊集 `active` 中（保留已有桶的累计用量与 `startedAt`）：
	 * - 已有其他活跃桶时先结清截至此刻的增量，再把缺失的并行活跃工单并入分摊集；
	 * - 当前无活跃桶且无自身 `reported` 缓存时以 `current` 对齐水位线，防止吞入历史空闲噪声。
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

	/** 导出待结算成员的桶与水位线快照，供暂停态持久化跨 `/reload` 或重启无损恢复。 */
	exportSnapshot(now = Date.now()): TaskUsageTrackerSnapshot {
		const members: TaskUsageTrackerSnapshot["members"] = [];
		const serializeBucket = (bucket: TaskBucket) => {
			const frozenPrior = this.resolveBucketDurationMs(bucket, now);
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

	/** 从暂停态快照恢复未结算分摊桶；已存在同成员状态时不覆盖，且支持按当前账本过滤已结单残留。 */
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
	 * 主队列任务进入 `executeTaskBody` 执行期时激活记账。
	 * 若该任务先前通过并行 `concurrentTasks` 或崩溃回填已累计了一部分用量，原样保留并更新元数据（如 worktree）。
	 */
	activatePrimary(taskId: string, meta: TaskMetricMeta, current: UsageSnapshot, now = Date.now()): void {
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		if (state.active.size > 0) {
			this.syncState(state, current, now);
		} else if (!state.reported.has(taskId)) {
			// 新单独占开跑前若无活跃任务且无自身提前交卷缓存，对齐起点水位线，避免误吃停活/空闲残留噪声。
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		this.bindTask(state, taskId, meta, false, now);
	}

	/** 非写角色挂载 `concurrentTasks` 时激活并发分摊：先结清现有任务截至此刻的独占增量，再并入活跃集合。 */
	activateConcurrent(taskId: string, meta: TaskMetricMeta, current: UsageSnapshot, now = Date.now()): void {
		const state = this.ensureMember(meta.member, meta.generation, current, now);
		this.syncState(state, current, now);
		if (state.active.size === 0) {
			state.watermark = cloneSnapshot(current);
			state.watermarkAt = now;
			state.lastReportedTaskId = undefined;
		}
		this.bindTask(state, taskId, meta, false, now);
	}

	/** `sendTalk` 重新激活待验收或新返工工单时恢复或新建累计桶。 */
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
			if (existingActive.priorDurationMs !== undefined && existingActive.segmentStartedAt === undefined) {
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
			if (existingSuspended.priorDurationMs !== undefined) {
				existingSuspended.segmentStartedAt = now;
			}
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
			if (existingReported.priorDurationMs !== undefined) {
				existingReported.segmentStartedAt = now;
			}
			state.active.set(taskId, existingReported);
			if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
			this.taskToMember.set(taskId, key);
			return;
		}
		state.active.set(taskId, {
			taskId,
			meta: { ...meta },
			accumulated: { usage: { ...ZERO_USAGE }, cost: 0 },
		});
		this.taskToMember.set(taskId, key);
	}

	/**
	 * 成员调 `report(kind="done")` 交卷时调用：
	 * - 若任务在 `active`：先把增量记入当前活跃集，再把该任务挪进 `reported`，停止分担其余仍在跑任务的后续消耗；
	 * - 若任务此前在 `queued` 排队（不在 `active`）：若水位线之上存在未归账消耗，立即捕获归入该任务，防止后续早退写入 0。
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
		// 排队新单尚未进入 executeTaskBody 就被成员提前执行并 report(done)。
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

	/** 成员调部门后原地改挂未结算用量桶的归属部门：meta 是激活时快照，不迁移会在结单时把消耗记到旧部门。 */
	reassignDepartment(member: string, department: string): void {
		for (const state of this.members.values()) {
			if (state.member !== member) continue;
			for (const bucket of [...state.active.values(), ...state.suspended.values(), ...state.reported.values()]) {
				bucket.meta = { ...bucket.meta, department };
			}
		}
	}

	/** 判断工单是否仍持有待结算（或已提前交卷/崩溃回填待记账）的用量桶。 */
	hasUnsettledBucket(member: string, generation: number, taskId: string): boolean {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return false;
		return state.active.has(taskId) || state.suspended.has(taskId) || state.reported.has(taskId);
	}

	/** 在不摘除桶的前提下计算该任务此刻对应的待结算用量（含尾段独占增量），用于锁内原子落盘判定。 */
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

	/** 结算并摘除工单桶，返回本次应写入 `metrics.jsonl` 的精确增量；找不到桶返回 undefined。 */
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
	 * 停活/解雇清理前只结算**已交卷**（`reported`）的桶，返回该任务应写 `done` 指标的用量。
	 *
	 * 这类工单已经删除了账本行，永远不会再进 `finish_task`，而 `settleDeliveredReport` 又以「账本行仍是
	 * `reportedDone`」为门，行没了只能早退 —— 不先消费掉这个桶，这一轮用量就随 `cancelTask` 一起蒸发。
	 * 只认 `reported`：仍在 `active` 的活还没交卷，不能被这里按 done 记账。
	 */
	consumeReportedTask(member: string, generation: number, taskId: string, now = Date.now()): TaskUsageSettlement | undefined {
		const state = this.findStateForTask(member, generation, taskId);
		if (!state) return undefined;
		const rep = state.reported.get(taskId);
		if (!rep) return undefined;
		state.reported.delete(taskId);
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
		const durationMs = this.resolveBucketDurationMs(rep, now);
		return {
			taskId,
			meta: { ...rep.meta },
			usage: { ...rep.accumulated.usage },
			cost: rep.accumulated.cost,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

	/** 仅当存在非零待结算增量时消费（用于 `settleDeliveredReport` 补记真实执行消耗、但不制造 0-token 假指标）。 */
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

	/** 取消 / `/steward stop` / 暂离清理工单时结清水位线并摘除桶，防止后续幸存工单继承其份额。 */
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
