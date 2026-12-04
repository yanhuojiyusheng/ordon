import type { ViewMessage } from "./types.js";

const MAX_CONCURRENT = 6;
const COALESCE_WINDOW_MS = 300;
/** 起飞：发送方边框高亮、整条路线以淡点线预告。 */
const LAUNCH_MS = 220;
/** 抵达：整条线点亮、目标边框反色闪一下。 */
const ARRIVE_MS = 500;
const ARRIVE_FLASH_MS = 220;
/** 余晖：线退回淡点线后消失。 */
const AFTERGLOW_MS = 650;
/** 飞行速度（格/秒）与时长上下限：短路线也要看得清，长路线不拖沓。 */
const FLY_CELLS_PER_SEC = 40;
const FLY_MIN_MS = 550;
const FLY_MAX_MS = 1_500;
const REDUCED_MOTION_MS = 1_200;
const TAIL_CELLS = 6;

export type ArrowPhase = "launch" | "fly" | "arrive" | "afterglow" | "static";

export interface ActiveArrowState {
	msg: ViewMessage;
	count: number;
	phase: ArrowPhase;
	/** 0..1 飞行进度。 */
	flyProgress: number;
	/** 发送方高亮（起飞期）。 */
	sourceGlow: boolean;
	/** 目标方反色闪烁（抵达期前两帧）。 */
	targetFlash: boolean;
	/** 拖尾长度（格数）。 */
	tailCells: number;
	/** 剩余生命比例（用于淡出或排序）。 */
	elapsedMs: number;
}

interface InternalArrow {
	msg: ViewMessage;
	startedAt: number;
	lastCoalescedAt: number;
	count: number;
	flyDurationMs: number;
}

/**
 * 消息箭头动画调度器（纯时钟驱动，无内部定时器，便于单测）。
 *
 * - 同时最多 6 条并发，超出的进入 FIFO 队列；
 * - 同一对 `(from, to, kind)` 在 300ms 内合并为一条并累加 `count`（显示 `×N`）；
 * - `motion: "off"` 时不播放飞行，直接以 `static` 阶段显示 1 秒后淡出；
 * - 支持 `paused` 冻结动画时钟。
 */
export class MessageAnimator {
	private active: InternalArrow[] = [];
	/** 排队项连同入队时的路线长度一起记住，补位时按真实距离算飞行时长。 */
	private queue: { msg: ViewMessage; pathLengthHint: number }[] = [];
	private motion: "on" | "off";
	private paused = false;
	private pausedAt: number | undefined;
	private pausedOffset = 0;

	constructor(motion: "on" | "off" = "on") {
		this.motion = motion;
	}

	setMotion(motion: "on" | "off"): void {
		this.motion = motion;
	}

	get isPaused(): boolean {
		return this.paused;
	}

	setPaused(paused: boolean, now = Date.now()): void {
		if (this.paused === paused) return;
		this.paused = paused;
		if (paused) {
			this.pausedAt = now;
		} else if (this.pausedAt !== undefined) {
			this.pausedOffset += Math.max(0, now - this.pausedAt);
			this.pausedAt = undefined;
		}
	}

	private clock(now: number): number {
		if (this.paused && this.pausedAt !== undefined) {
			return this.pausedAt - this.pausedOffset;
		}
		return now - this.pausedOffset;
	}

	/** 入队一条新消息（支持 300ms 合并）。 */
	enqueue(msg: ViewMessage, now = Date.now(), pathLengthHint = 40): void {
		const t = this.clock(now);
		// 先尝试与同收发方、同类型的近期动画合并。
		for (const item of this.active) {
			if (
				item.msg.from === msg.from &&
				item.msg.to === msg.to &&
				item.msg.kind === msg.kind &&
				t - item.lastCoalescedAt <= COALESCE_WINDOW_MS
			) {
				item.count += 1;
				item.msg = msg;
				item.lastCoalescedAt = t;
				return;
			}
		}
		if (this.active.length < MAX_CONCURRENT) {
			this.active.push(this.createItem(msg, t, pathLengthHint));
		} else {
			if (this.queue.length >= 64) this.queue.shift();
			this.queue.push({ msg, pathLengthHint });
		}
	}

	/** 手动重放一条历史消息（不合并，立刻进入播放）。 */
	replay(msg: ViewMessage, now = Date.now(), pathLengthHint = 40): void {
		const t = this.clock(now);
		if (this.active.length >= MAX_CONCURRENT) this.active.shift();
		this.active.push(this.createItem(msg, t, pathLengthHint));
	}

	private createItem(msg: ViewMessage, t: number, pathLengthHint: number): InternalArrow {
		const flyDurationMs = Math.max(FLY_MIN_MS, Math.min(FLY_MAX_MS, Math.round((pathLengthHint / FLY_CELLS_PER_SEC) * 1000)));
		return {
			msg,
			startedAt: t,
			lastCoalescedAt: t,
			count: 1,
			flyDurationMs,
		};
	}

	/** 推进动画并返回当前所有活跃箭头状态。 */
	tick(now = Date.now()): ActiveArrowState[] {
		const t = this.clock(now);
		const nextActive: InternalArrow[] = [];
		const out: ActiveArrowState[] = [];

		for (const item of this.active) {
			const elapsed = Math.max(0, t - item.startedAt);
			const totalMs =
				this.motion === "off"
					? REDUCED_MOTION_MS
					: LAUNCH_MS + item.flyDurationMs + ARRIVE_MS + AFTERGLOW_MS;
			if (elapsed >= totalMs) continue;
			nextActive.push(item);

			if (this.motion === "off") {
				out.push({
					msg: item.msg,
					count: item.count,
					phase: "static",
					flyProgress: 1,
					sourceGlow: false,
					targetFlash: false,
					tailCells: TAIL_CELLS,
					elapsedMs: elapsed,
				});
				continue;
			}

			if (elapsed < LAUNCH_MS) {
				out.push({
					msg: item.msg,
					count: item.count,
					phase: "launch",
					flyProgress: 0,
					sourceGlow: true,
					targetFlash: false,
					tailCells: TAIL_CELLS,
					elapsedMs: elapsed,
				});
			} else if (elapsed < LAUNCH_MS + item.flyDurationMs) {
				const flyElapsed = elapsed - LAUNCH_MS;
				out.push({
					msg: item.msg,
					count: item.count,
					phase: "fly",
					flyProgress: Math.min(1, flyElapsed / item.flyDurationMs),
					sourceGlow: false,
					targetFlash: false,
					tailCells: TAIL_CELLS,
					elapsedMs: elapsed,
				});
			} else if (elapsed < LAUNCH_MS + item.flyDurationMs + ARRIVE_MS) {
				const arriveElapsed = elapsed - LAUNCH_MS - item.flyDurationMs;
				out.push({
					msg: item.msg,
					count: item.count,
					phase: "arrive",
					flyProgress: 1,
					sourceGlow: false,
					targetFlash: arriveElapsed < ARRIVE_FLASH_MS,
					tailCells: TAIL_CELLS,
					elapsedMs: elapsed,
				});
			} else {
				out.push({
					msg: item.msg,
					count: item.count,
					phase: "afterglow",
					flyProgress: 1,
					sourceGlow: false,
					targetFlash: false,
					tailCells: TAIL_CELLS,
					elapsedMs: elapsed,
				});
			}
		}

		this.active = nextActive;
		while (this.active.length < MAX_CONCURRENT && this.queue.length > 0) {
			const queued = this.queue.shift()!;
			const item = this.createItem(queued.msg, t, queued.pathLengthHint);
			this.active.push(item);
			out.push({
				msg: item.msg,
				count: 1,
				phase: this.motion === "off" ? "static" : "launch",
				flyProgress: this.motion === "off" ? 1 : 0,
				sourceGlow: this.motion !== "off",
				targetFlash: false,
				tailCells: TAIL_CELLS,
				elapsedMs: 0,
			});
		}

		return out;
	}

	get hasActive(): boolean {
		return this.active.length > 0 || this.queue.length > 0;
	}

	clear(): void {
		this.active = [];
		this.queue = [];
	}
}
