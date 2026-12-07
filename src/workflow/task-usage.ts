import { ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";
import { usageDelta } from "./metrics.js";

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
}

interface TaskBucket {
	taskId: string;
	meta: TaskMetricMeta;
	accumulated: UsageSnapshot;
}

interface MemberUsageState {
	member: string;
	generation: number;
	watermark: UsageSnapshot;
	watermarkAt: number;
	active: Map<string, TaskBucket>;
	reported: Map<string, TaskBucket>;
	lastReportedTaskId?: string;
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
				reported: new Map(),
			};
			this.members.set(key, state);
		}
		return state;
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

	/**
	 * 主队列任务进入 `executeTaskBody` 执行期时激活记账。
	 * 若该任务先前通过并行 `concurrentTasks` 已累计了一部分用量，原样保留并更新元数据（如 worktree）。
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
		this.bindTask(state, taskId, meta, false);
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
		this.bindTask(state, taskId, meta, false);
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
		this.bindTask(state, taskId, meta, true);
	}

	private bindTask(state: MemberUsageState, taskId: string, meta: TaskMetricMeta, updateStartedAtOnReopen: boolean): void {
		const key = memberKey(state.member, state.generation);
		const existingActive = state.active.get(taskId);
		if (existingActive) {
			existingActive.meta = {
				...meta,
				startedAt: existingActive.meta.startedAt,
			};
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
			state.active.delete(taskId);
			state.reported.set(taskId, entry);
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
			for (const bucket of [...state.active.values(), ...state.reported.values()]) {
				bucket.meta = { ...bucket.meta, department };
			}
		}
	}

	/** 判断工单是否仍持有待结算（或已提前交卷待记账）的用量桶。 */
	hasUnsettledBucket(member: string, generation: number, taskId: string): boolean {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return false;
		return state.active.has(taskId) || state.reported.has(taskId);
	}

	/** 在不摘除桶的前提下计算该任务此刻对应的待结算用量（含尾段独占增量），用于锁内原子落盘判定。 */
	peekTask(member: string, generation: number, taskId: string, current: UsageSnapshot, now = Date.now()): TaskUsageSettlement | undefined {
		const state = this.members.get(memberKey(member, generation));
		if (!state) return undefined;
		this.syncState(state, current, now);
		const active = state.active.get(taskId);
		if (active) {
			return { taskId, meta: { ...active.meta }, usage: { ...active.accumulated.usage }, cost: active.accumulated.cost };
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
		return { taskId, meta: { ...rep.meta }, usage: totalSnap.usage, cost: totalSnap.cost };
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
			return {
				taskId,
				meta: { ...active.meta },
				usage: { ...active.accumulated.usage },
				cost: active.accumulated.cost,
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
		return {
			taskId,
			meta: { ...rep.meta },
			usage: { ...rep.accumulated.usage },
			cost: rep.accumulated.cost,
		};
	}

	/**
	 * 停活/解雇清理前只结算**已交卷**（`reported`）的桶，返回该任务应写 `done` 指标的用量。
	 *
	 * 这类工单已经删除了账本行，永远不会再进 `finish_task`，而 `settleDeliveredReport` 又以「账本行仍是
	 * `reportedDone`」为门，行没了只能早退 —— 不先消费掉这个桶，这一轮用量就随 `cancelTask` 一起蒸发。
	 * 只认 `reported`：仍在 `active` 的活还没交卷，不能被这里按 done 记账。
	 */
	consumeReportedTask(member: string, generation: number, taskId: string): TaskUsageSettlement | undefined {
		const state = this.findStateForTask(member, generation, taskId);
		if (!state) return undefined;
		const rep = state.reported.get(taskId);
		if (!rep) return undefined;
		state.reported.delete(taskId);
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
		return {
			taskId,
			meta: { ...rep.meta },
			usage: { ...rep.accumulated.usage },
			cost: rep.accumulated.cost,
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
		state.reported.delete(taskId);
		if (state.lastReportedTaskId === taskId) state.lastReportedTaskId = undefined;
		if (this.taskToMember.get(taskId) === memberKey(state.member, state.generation)) {
			this.taskToMember.delete(taskId);
		}
	}

	private findStateForTask(member: string, generation: number, taskId: string): MemberUsageState | undefined {
		const direct = this.members.get(memberKey(member, generation));
		if (direct && (direct.active.has(taskId) || direct.reported.has(taskId))) return direct;
		const mappedKey = this.taskToMember.get(taskId);
		return mappedKey ? this.members.get(mappedKey) : undefined;
	}
}
