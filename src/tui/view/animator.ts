import type { ViewMessage } from "./types.js";

const MAX_CONCURRENT = 6;
const COALESCE_WINDOW_MS = 300;
/** Takeoff: the sender border is highlighted and the whole route previewed as a faint dotted line. */
const LAUNCH_MS = 220;
/** Arrival: the whole line lights up and the target border flashes in reverse video once. */
const ARRIVE_MS = 500;
const ARRIVE_FLASH_MS = 220;
/** Afterglow: the line drops back to a faint dotted line and then disappears. */
const AFTERGLOW_MS = 650;
/** Flight speed (cells/sec) and duration bounds: short routes must stay readable, long routes must not drag. */
const FLY_CELLS_PER_SEC = 40;
const FLY_MIN_MS = 550;
const FLY_MAX_MS = 1_500;
const REDUCED_MOTION_MS = 1_200;

export type ArrowPhase = "launch" | "fly" | "arrive" | "afterglow" | "static";

export interface ActiveArrowState {
	msg: ViewMessage;
	count: number;
	phase: ArrowPhase;
	/** Flight progress 0..1. */
	flyProgress: number;
	/** Sender highlight (takeoff phase). */
	sourceGlow: boolean;
	/** Target reverse-video flash (first two frames of the arrival phase). */
	targetFlash: boolean;
	/** Remaining life ratio (for fading out or ordering). */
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
 * Message arrow animation scheduler (purely clock-driven with no internal timers, easy to unit test).
 *
 * - at most 6 concurrent; extras go into a FIFO queue;
 * - the same `(from, to, kind)` within 300ms merges into one arrow and accumulates `count` (rendered `×N`);
 * - with `motion: "off"` nothing flies; it shows in the `static` phase for 1s and then fades out;
 * - supports `paused` to freeze the animation clock.
 */
export class MessageAnimator {
	private active: InternalArrow[] = [];
	/** Queue entries remember the route length at enqueue time so a promoted slot is timed by the real distance. */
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

	/** Enqueue a new message (merged when within 300ms). */
	enqueue(msg: ViewMessage, now = Date.now(), pathLengthHint = 40): void {
		const t = this.clock(now);
		// Try merging into an active arrow first: same sender/receiver, same kind and ≤ 300ms since that arrow's last merge; only body and count are updated, the start point stays, queued items never merge.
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

	/** Manually replay a history message (no merging, starts playing immediately). */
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

	/** Advance the animation and return the state of all active arrows. */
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
