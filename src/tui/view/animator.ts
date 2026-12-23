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
/** Brief beat after an upstream hop arrives at a relay hub (e.g. a pool) before the forwarding hop launches. */
const RELAY_PAUSE_MS = 100;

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
	/** All taskIds carried by this arrow (including coalesced dispatches) so relayed hops chain accurately. */
	taskIds: Set<string>;
}

interface QueuedArrow {
	msg: ViewMessage;
	pathLengthHint: number;
	taskIds: Set<string>;
}

interface StagedArrow {
	msg: ViewMessage;
	pathLengthHint: number;
	/** Clock time at which this relayed hop launches (`undefined` while its upstream hop is still in `queue`). */
	launchAt: number | undefined;
	waitForTo: string;
	waitForTaskId: string;
}

/**
 * Message arrow animation scheduler (purely clock-driven with no internal timers, easy to unit test).
 *
 * - at most 6 concurrent; extras go into a FIFO queue;
 * - the same `(from, to, kind)` within 300ms merges into one arrow and accumulates `count` (rendered `×N`);
 * - relay hops whose `(from, taskId)` matches an in-flight upstream arrow's `(to, taskId)` (e.g. boss → pool → member)
 *   wait in a staged buffer until the upstream hop arrives, then fan out from the relay hub;
 * - with `motion: "off"` nothing flies; it shows in the `static` phase for 1.2s and then fades out;
 * - supports `paused` to freeze the animation clock.
 */
export class MessageAnimator {
	private active: InternalArrow[] = [];
	/** Queue entries remember the route length at enqueue time so a promoted slot is timed by the real distance. */
	private queue: QueuedArrow[] = [];
	/** Relayed second-hop arrows waiting for their upstream hop to arrive at the relay hub. */
	private staged: StagedArrow[] = [];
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

	private flyDurationFor(pathLengthHint: number): number {
		return Math.max(FLY_MIN_MS, Math.min(FLY_MAX_MS, Math.round((pathLengthHint / FLY_CELLS_PER_SEC) * 1000)));
	}

	/**
	 * Enqueue a new message (merged when within 300ms; staged behind an in-flight upstream hop when relayed).
	 * Returns the estimated delay in ms before launch (`0` for immediate arrows, `> 0` for staged relay hops).
	 */
	enqueue(msg: ViewMessage, now = Date.now(), pathLengthHint = 40): number {
		const t = this.clock(now);

		// Pool relay chaining: when a task is dispatched to a pool and immediately forwarded to a member,
		// both hops share `(poolId, taskId)`. Hold the forwarding hop (`pool:<name> → member`) until the
		// upstream hop (`dispatcher → pool:<name>`) arrives at the pool hub.
		if (this.motion === "on" && msg.taskId && msg.from.startsWith("pool:")) {
			const taskId = msg.taskId;
			const activeUpstream = this.active.find((item) => item.msg.to === msg.from && item.taskIds.has(taskId));
			if (activeUpstream) {
				const arriveAt = activeUpstream.startedAt + LAUNCH_MS + activeUpstream.flyDurationMs + RELAY_PAUSE_MS;
				if (t < arriveAt) {
					if (this.staged.length >= 64) this.staged.shift();
					this.staged.push({
						msg,
						pathLengthHint,
						launchAt: arriveAt,
						waitForTo: msg.from,
						waitForTaskId: taskId,
					});
					return arriveAt - t;
				}
			}
			const queuedUpstream = this.queue.find((item) => item.msg.to === msg.from && item.taskIds.has(taskId));
			if (queuedUpstream) {
				if (this.staged.length >= 64) this.staged.shift();
				this.staged.push({
					msg,
					pathLengthHint,
					launchAt: undefined,
					waitForTo: msg.from,
					waitForTaskId: taskId,
				});
				return LAUNCH_MS + this.flyDurationFor(queuedUpstream.pathLengthHint) + RELAY_PAUSE_MS;
			}
			const stagedUpstream = this.staged.find((item) => item.msg.to === msg.from && item.msg.taskId === taskId);
			if (stagedUpstream) {
				const estLaunch =
					stagedUpstream.launchAt !== undefined
						? stagedUpstream.launchAt + LAUNCH_MS + this.flyDurationFor(stagedUpstream.pathLengthHint) + RELAY_PAUSE_MS
						: undefined;
				if (this.staged.length >= 64) this.staged.shift();
				this.staged.push({
					msg,
					pathLengthHint,
					launchAt: estLaunch,
					waitForTo: msg.from,
					waitForTaskId: taskId,
				});
				return estLaunch !== undefined
					? Math.max(0, estLaunch - t)
					: LAUNCH_MS + this.flyDurationFor(stagedUpstream.pathLengthHint) + RELAY_PAUSE_MS;
			}
		}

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
				if (msg.taskId) item.taskIds.add(msg.taskId);
				return 0;
			}
		}
		if (this.active.length < MAX_CONCURRENT) {
			this.active.push(this.createItem(msg, t, pathLengthHint));
		} else {
			if (this.queue.length >= 64) this.queue.shift();
			const taskIds = new Set<string>();
			if (msg.taskId) taskIds.add(msg.taskId);
			this.queue.push({ msg, pathLengthHint, taskIds });
		}
		return 0;
	}

	/** Manually replay a history message (no merging or staging, starts playing immediately). */
	replay(msg: ViewMessage, now = Date.now(), pathLengthHint = 40): void {
		const t = this.clock(now);
		if (this.active.length >= MAX_CONCURRENT) this.active.shift();
		this.active.push(this.createItem(msg, t, pathLengthHint));
	}

	private createItem(msg: ViewMessage, t: number, pathLengthHint: number, seedTaskIds?: ReadonlySet<string>): InternalArrow {
		const flyDurationMs = this.flyDurationFor(pathLengthHint);
		const taskIds = new Set<string>(seedTaskIds);
		if (msg.taskId) taskIds.add(msg.taskId);
		return {
			msg,
			startedAt: t,
			lastCoalescedAt: t,
			count: 1,
			flyDurationMs,
			taskIds,
		};
	}

	private initialArrowState(item: InternalArrow): ActiveArrowState {
		return {
			msg: item.msg,
			count: item.count,
			phase: this.motion === "off" ? "static" : "launch",
			flyProgress: this.motion === "off" ? 1 : 0,
			sourceGlow: this.motion !== "off",
			targetFlash: false,
			elapsedMs: 0,
		};
	}

	private stampStagedFor(upstream: InternalArrow): void {
		if (upstream.taskIds.size === 0) return;
		const arriveAt = upstream.startedAt + LAUNCH_MS + upstream.flyDurationMs + RELAY_PAUSE_MS;
		for (const st of this.staged) {
			if (st.launchAt === undefined && st.waitForTo === upstream.msg.to && upstream.taskIds.has(st.waitForTaskId)) {
				st.launchAt = arriveAt;
			}
		}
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

		// Promote any staged relay hops whose upstream has arrived (or when motion is turned off / upstream vanished).
		const stillStaged: StagedArrow[] = [];
		const readyStaged: StagedArrow[] = [];
		for (const st of this.staged) {
			if (this.motion === "off") {
				readyStaged.push(st);
				continue;
			}
			if (st.launchAt === undefined) {
				const activeUp = nextActive.find((item) => item.msg.to === st.waitForTo && item.taskIds.has(st.waitForTaskId));
				if (activeUp) {
					st.launchAt = activeUp.startedAt + LAUNCH_MS + activeUp.flyDurationMs + RELAY_PAUSE_MS;
				} else {
					const hasPendingUp =
						this.queue.some((item) => item.msg.to === st.waitForTo && item.taskIds.has(st.waitForTaskId)) ||
						stillStaged.some((item) => item.msg.to === st.waitForTo && item.msg.taskId === st.waitForTaskId);
					if (!hasPendingUp) {
						readyStaged.push(st);
						continue;
					}
				}
			}
			if (st.launchAt !== undefined && t >= st.launchAt) {
				readyStaged.push(st);
			} else {
				stillStaged.push(st);
			}
		}
		this.staged = stillStaged;

		for (const st of readyStaged) {
			let merged = false;
			for (let i = 0; i < nextActive.length; i++) {
				const item = nextActive[i]!;
				if (
					item.msg.from === st.msg.from &&
					item.msg.to === st.msg.to &&
					item.msg.kind === st.msg.kind &&
					t - item.lastCoalescedAt <= COALESCE_WINDOW_MS
				) {
					item.count += 1;
					item.msg = st.msg;
					item.lastCoalescedAt = t;
					if (st.msg.taskId) item.taskIds.add(st.msg.taskId);
					if (out[i]) {
						out[i]!.count = item.count;
						out[i]!.msg = item.msg;
					}
					merged = true;
					break;
				}
			}
			if (merged) continue;
			if (nextActive.length < MAX_CONCURRENT) {
				const item = this.createItem(st.msg, t, st.pathLengthHint);
				nextActive.push(item);
				out.push(this.initialArrowState(item));
				this.stampStagedFor(item);
			} else {
				if (this.queue.length >= 64) this.queue.shift();
				const taskIds = new Set<string>();
				if (st.msg.taskId) taskIds.add(st.msg.taskId);
				this.queue.push({ msg: st.msg, pathLengthHint: st.pathLengthHint, taskIds });
			}
		}

		this.active = nextActive;
		while (this.active.length < MAX_CONCURRENT && this.queue.length > 0) {
			const queued = this.queue.shift()!;
			const item = this.createItem(queued.msg, t, queued.pathLengthHint, queued.taskIds);
			this.active.push(item);
			out.push(this.initialArrowState(item));
			this.stampStagedFor(item);
		}

		return out;
	}

	/** Messages staged behind an upstream hop or waiting in the overflow queue (their target cards must hold bubbles until arrival). */
	pendingMessages(): readonly ViewMessage[] {
		if (this.staged.length === 0 && this.queue.length === 0) return [];
		return [...this.staged.map((s) => s.msg), ...this.queue.map((q) => q.msg)];
	}

	get hasActive(): boolean {
		return this.active.length > 0 || this.queue.length > 0 || this.staged.length > 0;
	}

	clear(): void {
		this.active = [];
		this.queue = [];
		this.staged = [];
	}
}
