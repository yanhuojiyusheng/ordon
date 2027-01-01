/**
 * Domain-agnostic, load-aware staggered FIFO scheduler for host workflow `{ run }` gates.
 *
 * Design invariants:
 * - **Microkernel neutrality**: never inspects command strings or project-specific tool names;
 *   all admission decisions rely purely on OS-level CPU & memory feedback.
 * - **Non-starving floor**: when zero gates are running, the FIFO head always starts immediately
 *   regardless of background host load (minConcurrency = 1).
 * - **Staggered slow-start (never thundering-herd)**: when ≥1 gate is already running, at most
 *   ONE additional gate may be admitted per `warmupMs` interval, and only after sampling fresh
 *   post-launch CPU & available-memory headroom. This prevents N simultaneous heavy builds from
 *   stamping into an idle machine before the first process ramps up.
 * - **Zero idle overhead**: the re-evaluation timer runs only while the queue is non-empty and
 *   uses `.unref()` so it never blocks Node process shutdown.
 */

import { readFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem, type CpuInfo } from "node:os";
import type { GateQueueConfig } from "../team/types.js";

export type { GateQueueConfig };

export interface ResolvedGateQueueConfig {
	maxConcurrency: number;
	maxCpuRatio: number;
	minFreeMemRatio: number;
	warmupMs: number;
	pollMs: number;
}

export interface SystemLoadSnapshot {
	/** Effective CPU utilization in `[0, 1]` (higher of instant tick delta and POSIX 1m load/core). */
	cpuRatio: number;
	/** Available RAM divided by total RAM in `[0, 1]`. */
	availableMemRatio: number;
	/** Available RAM in bytes (`MemAvailable` on Linux, `os.freemem()` elsewhere). */
	availableMemBytes: number;
	/** Total RAM in bytes. */
	totalMemBytes: number;
	/** Logical CPU core count (`>= 1`). */
	cpuCount: number;
}

export interface GateQueueSnapshot {
	runningCount: number;
	queuedCount: number;
	maxConcurrency: number;
	throttled: boolean;
	pressureRunningCount?: number;
	pressureQueuedCount?: number;
	lastSample?: SystemLoadSnapshot;
}

/** Live per-gate queue/execution timing entry exposed to read-only display surfaces (`/ordon view`). */
export interface GateQueueEntryInfo {
	status: "queued" | "running";
	/** 1-based FIFO position when `status === "queued"`. */
	position?: number;
	/** Epoch ms when the gate entered `GateQueue` (`queued`) or started executing (`running`). */
	sinceAt: number;
}

export interface GatePermit {
	readonly key: string;
	release(): void;
}

export interface GateQueueOptions {
	config?: GateQueueConfig;
	/** Injectable system load sampler for deterministic testing. */
	sampleLoad?: () => SystemLoadSnapshot;
	/** Injectable baseline reset hook invoked when a new gate starts executing. */
	resetLoadBaseline?: () => void;
	/** Injectable monotonic clock (ms) for deterministic testing. */
	now?: () => number;
	/** Injectable CPU count for default `maxConcurrency` derivation in tests. */
	cpuCount?: number;
}

export const DEFAULT_GATE_QUEUE_MAX_CPU_RATIO = 0.85;
export const DEFAULT_GATE_QUEUE_MIN_FREE_MEM_RATIO = 0.15;
export const DEFAULT_GATE_QUEUE_WARMUP_MS = 2_000;
export const DEFAULT_GATE_QUEUE_POLL_MS = 2_500;
const MIN_FREE_MEM_FLOOR_BYTES = 512 * 1024 * 1024;

export function defaultGateMaxConcurrency(cpuCount = Math.max(1, cpus().length)): number {
	const safeCores = Math.max(1, Math.floor(cpuCount));
	return Math.max(1, Math.min(6, Math.floor(safeCores * 0.75)));
}

export function resolveGateQueueConfig(
	raw?: GateQueueConfig,
	cpuCount?: number,
): ResolvedGateQueueConfig {
	const clampNum = (value: unknown, min: number, max: number, fallback: number, int = false): number => {
		if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
		const bounded = Math.min(max, Math.max(min, value));
		return int ? Math.floor(bounded) : bounded;
	};
	return {
		maxConcurrency: clampNum(raw?.maxConcurrency, 1, 32, defaultGateMaxConcurrency(cpuCount), true),
		maxCpuRatio: clampNum(raw?.maxCpuRatio, 0.1, 0.99, DEFAULT_GATE_QUEUE_MAX_CPU_RATIO),
		minFreeMemRatio: clampNum(raw?.minFreeMemRatio, 0.05, 0.8, DEFAULT_GATE_QUEUE_MIN_FREE_MEM_RATIO),
		warmupMs: clampNum(raw?.warmupMs, 0, 60_000, DEFAULT_GATE_QUEUE_WARMUP_MS, true),
		pollMs: clampNum(raw?.pollMs, 50, 60_000, DEFAULT_GATE_QUEUE_POLL_MS, true),
	};
}

/** Parse `MemAvailable` (bytes) from Linux `/proc/meminfo` text; returns `undefined` if absent or malformed. */
export function parseProcMemAvailableBytes(meminfoText: string): number | undefined {
	const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfoText);
	if (!match) return undefined;
	const kb = Number.parseInt(match[1]!, 10);
	if (!Number.isFinite(kb) || kb < 0) return undefined;
	return kb * 1024;
}

interface CpuTickTotals {
	idle: number;
	total: number;
}

/** Sum idle and total ticks across all logical CPUs. */
export function sumCpuTicks(list: readonly CpuInfo[]): CpuTickTotals {
	let idle = 0;
	let total = 0;
	for (const cpu of list) {
		const t = cpu.times;
		const cpuIdle = t.idle;
		const cpuTotal = t.user + t.nice + t.sys + t.idle + t.irq;
		idle += cpuIdle;
		total += cpuTotal;
	}
	return { idle, total };
}

/** Compute CPU utilization ratio `[0, 1]` between two `sumCpuTicks` snapshots; returns `undefined` if delta is zero. */
export function computeCpuDeltaRatio(prev: CpuTickTotals | undefined, next: CpuTickTotals): number | undefined {
	if (!prev) return undefined;
	const totalDelta = next.total - prev.total;
	const idleDelta = next.idle - prev.idle;
	if (totalDelta <= 0) return undefined;
	const busy = Math.max(0, totalDelta - Math.max(0, idleDelta));
	return Math.min(1, Math.max(0, busy / totalDelta));
}

/**
 * Cross-platform OS load sampler combining `os.cpus()` tick deltas, POSIX 1m loadavg/core,
 * and Linux `/proc/meminfo` `MemAvailable` (falling back to `os.freemem()`).
 */
export class SystemLoadSampler {
	private prevTicks: CpuTickTotals | undefined;

	resetBaseline(): void {
		const list = cpus();
		this.prevTicks = list.length > 0 ? sumCpuTicks(list) : undefined;
	}

	sample(): SystemLoadSnapshot {
		const list = cpus();
		const cpuCount = Math.max(1, list.length);
		const currentTicks = list.length > 0 ? sumCpuTicks(list) : { idle: 0, total: 0 };
		const deltaCpu = list.length > 0 ? computeCpuDeltaRatio(this.prevTicks, currentTicks) : undefined;
		this.prevTicks = list.length > 0 ? currentTicks : undefined;

		let loadCpu = 0;
		if (process.platform !== "win32") {
			const load1m = loadavg()[0] ?? 0;
			if (Number.isFinite(load1m) && load1m > 0) {
				loadCpu = Math.min(1, load1m / cpuCount);
			}
		}
		// Prefer the exact real-time all-core CPU tick delta over the warmup/poll window whenever a baseline exists;
		// POSIX 1m loadavg lags 30-60s after a build burst ends and is only needed as a cold-start fallback.
		const cpuRatio = deltaCpu !== undefined ? deltaCpu : loadCpu;

		const totalMemBytes = Math.max(1, totalmem());
		let availableMemBytes = Math.max(0, freemem());
		if (process.platform === "linux") {
			try {
				const parsed = parseProcMemAvailableBytes(readFileSync("/proc/meminfo", "utf8"));
				if (parsed !== undefined) availableMemBytes = Math.min(totalMemBytes, parsed);
			} catch {
				// Fall back to os.freemem() when /proc/meminfo is unavailable.
			}
		}
		const availableMemRatio = Math.min(1, Math.max(0, availableMemBytes / totalMemBytes));

		return {
			cpuRatio,
			availableMemRatio,
			availableMemBytes,
			totalMemBytes,
			cpuCount,
		};
	}
}

interface QueuedWaiter {
	key: string;
	enqueuedAt: number;
	signal?: AbortSignal;
	onAbort?: () => void;
	resolve: (permit: GatePermit | null) => void;
}

export class GateQueue {
	private config: ResolvedGateQueueConfig;
	private readonly cpuCountOverride?: number;
	private readonly sampler: SystemLoadSampler;
	private readonly sampleLoad: () => SystemLoadSnapshot;
	private readonly resetLoadBaseline: () => void;
	private readonly now: () => number;

	private readonly running = new Map<GatePermit, number>();
	private readonly queued: QueuedWaiter[] = [];
	/** Non-slot OS-pressure admission channel (used by non-lightweight member `bash` commands so idle waits like `sleep` never consume `maxConcurrency` slots). */
	private readonly pressureRunning = new Map<GatePermit, number>();
	private readonly pressureQueued: QueuedWaiter[] = [];
	private lastAdmitAt = 0;
	private lastPressureAdmitAt = 0;
	private lastSample?: SystemLoadSnapshot;
	private lastSampleAt = 0;
	private throttled = false;
	private timer?: ReturnType<typeof setTimeout>;
	private pressureTimer?: ReturnType<typeof setTimeout>;

	constructor(options: GateQueueOptions = {}) {
		this.cpuCountOverride = options.cpuCount;
		this.config = resolveGateQueueConfig(options.config, options.cpuCount);
		this.sampler = new SystemLoadSampler();
		this.sampleLoad = options.sampleLoad ?? (() => this.sampler.sample());
		this.resetLoadBaseline = options.resetLoadBaseline ?? (() => this.sampler.resetBaseline());
		this.now = options.now ?? (() => Date.now());
	}

	updateConfig(raw?: GateQueueConfig): void {
		this.config = resolveGateQueueConfig(raw, this.cpuCountOverride);
		this.evaluate();
		this.evaluatePressure();
	}

	isQueued(key: string): boolean {
		return this.queued.some((item) => item.key === key);
	}

	/** 1-based FIFO position of a queued fixed-slot gate, or `undefined` when not waiting in the queue. */
	queuePosition(key: string): number | undefined {
		const idx = this.queued.findIndex((item) => item.key === key);
		return idx >= 0 ? idx + 1 : undefined;
	}

	/** 1-based FIFO position of a queued non-slot pressure waiter, or `undefined` when not waiting. */
	pressureQueuePosition(key: string): number | undefined {
		const idx = this.pressureQueued.findIndex((item) => item.key === key);
		return idx >= 0 ? idx + 1 : undefined;
	}

	snapshot(): GateQueueSnapshot {
		return {
			runningCount: this.running.size,
			queuedCount: this.queued.length,
			maxConcurrency: this.config.maxConcurrency,
			throttled: this.throttled,
			pressureRunningCount: this.pressureRunning.size,
			pressureQueuedCount: this.pressureQueued.length,
			...(this.lastSample ? { lastSample: this.lastSample } : {}),
		};
	}

	/** Snapshot of every currently running or FIFO-queued gate keyed by its task/run key. */
	entries(): Map<string, GateQueueEntryInfo> {
		const out = new Map<string, GateQueueEntryInfo>();
		for (const [permit, startedAt] of this.running) {
			out.set(permit.key, { status: "running", sinceAt: startedAt });
		}
		for (let i = 0; i < this.queued.length; i += 1) {
			const item = this.queued[i]!;
			out.set(item.key, { status: "queued", position: i + 1, sinceAt: item.enqueuedAt });
		}
		return out;
	}

	/**
	 * Synchronous fast-path acquisition: returns a `GatePermit` immediately only when no FIFO waiters
	 * are ahead and the queue's non-starving floor or staggered-warmup headroom allows immediate entry.
	 * Otherwise returns `undefined` so callers can enqueue asynchronously via `acquire()`.
	 */
	tryAcquireImmediate(key: string): GatePermit | undefined {
		if (this.queued.length > 0) return undefined;
		if (this.running.size === 0) {
			return this.createPermit(key);
		}
		if (this.running.size >= this.config.maxConcurrency) {
			return undefined;
		}
		const lastAnyAdmit = Math.max(this.lastAdmitAt, this.lastPressureAdmitAt);
		const elapsed = this.now() - lastAnyAdmit;
		if (this.config.warmupMs > 0 && elapsed < this.config.warmupMs) {
			return undefined;
		}
		const now = this.now();
		const sample = this.sampleLoad();
		this.lastSample = sample;
		this.lastSampleAt = now;
		if (!this.hasHeadroom(sample)) {
			this.throttled = true;
			return undefined;
		}
		return this.createPermit(key);
	}

	/**
	 * Enqueue a gate for execution in strict FIFO order.
	 * Returns a `GatePermit` once admitted, or `null` if aborted/cleared while waiting.
	 */
	acquire(key: string, signal?: AbortSignal): Promise<GatePermit | null> {
		if (signal?.aborted) return Promise.resolve(null);
		return new Promise<GatePermit | null>((resolve) => {
			const waiter: QueuedWaiter = { key, enqueuedAt: this.now(), signal, resolve };
			if (signal) {
				const onAbort = (): void => {
					this.removeQueuedWaiter(waiter, null);
					this.evaluate();
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.queued.push(waiter);
			this.evaluate();
		});
	}

	/**
	 * Enqueue a non-lightweight command on the **non-slot OS-pressure admission channel**.
	 *
	 * Unlike `acquire()` (which enforces the fixed `maxConcurrency` ceiling for `{ run }` gates and `bg_task`),
	 * this channel does NOT consume `maxConcurrency` slots:
	 * - When nothing else is running (non-starving floor), admits immediately (0ms delay).
	 * - When other commands are active, staggers concurrent launches by `warmupMs` and checks live OS CPU &
	 *   `MemAvailable` headroom — so zero-load waits (`sleep`, slow network) never starve builds, while
	 *   concurrent heavy `bash` bursts (`pnpm test`, `vitest`, `tsc`) stagger and brake on real pressure.
	 */
	acquirePressureGate(key: string, signal?: AbortSignal): Promise<GatePermit | null> {
		if (signal?.aborted) return Promise.resolve(null);
		return new Promise<GatePermit | null>((resolve) => {
			const waiter: QueuedWaiter = { key, enqueuedAt: this.now(), signal, resolve };
			if (signal) {
				const onAbort = (): void => {
					this.removePressureWaiter(waiter, null);
					this.evaluatePressure();
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.pressureQueued.push(waiter);
			this.evaluatePressure();
		});
	}

	/** Number of currently active non-slot pressure permits (observability / tests). */
	get pressureRunningCount(): number {
		return this.pressureRunning.size;
	}

	/** Number of currently queued non-slot pressure waiters (observability / tests). */
	get pressureQueuedCount(): number {
		return this.pressureQueued.length;
	}

	/** Remove all queued waiters (resolving them to `null`) and clear any pending probe timer. */
	clear(): void {
		this.clearTimer();
		this.clearPressureTimer();
		this.throttled = false;
		while (this.queued.length > 0) {
			const waiter = this.queued.shift()!;
			this.detachAbort(waiter);
			waiter.resolve(null);
		}
		while (this.pressureQueued.length > 0) {
			const waiter = this.pressureQueued.shift()!;
			this.detachAbort(waiter);
			waiter.resolve(null);
		}
	}

	private hasHeadroom(sample: SystemLoadSnapshot): boolean {
		const minFreeBytes = Math.min(MIN_FREE_MEM_FLOOR_BYTES, sample.totalMemBytes * this.config.minFreeMemRatio);
		return (
			sample.cpuRatio < this.config.maxCpuRatio &&
			sample.availableMemRatio >= this.config.minFreeMemRatio &&
			sample.availableMemBytes >= minFreeBytes
		);
	}

	private createPermit(key: string): GatePermit {
		let released = false;
		const permit: GatePermit = {
			key,
			release: () => {
				if (released) return;
				released = true;
				this.running.delete(permit);
				this.evaluate();
				this.evaluatePressure();
			},
		};
		const admittedAt = this.now();
		this.running.set(permit, admittedAt);
		this.lastAdmitAt = admittedAt;
		this.throttled = false;
		// Reset CPU tick baseline and invalidate sample cache on admission so the post-warmup probe captures the new gate's real load.
		this.lastSampleAt = 0;
		this.resetLoadBaseline();
		return permit;
	}

	private createPressurePermit(key: string): GatePermit {
		let released = false;
		const permit: GatePermit = {
			key,
			release: () => {
				if (released) return;
				released = true;
				this.pressureRunning.delete(permit);
				this.evaluatePressure();
				this.evaluate();
			},
		};
		const admittedAt = this.now();
		this.pressureRunning.set(permit, admittedAt);
		this.lastPressureAdmitAt = admittedAt;
		this.lastSampleAt = 0;
		this.resetLoadBaseline();
		return permit;
	}

	private admitPressureHead(): void {
		const waiter = this.pressureQueued.shift();
		if (!waiter) return;
		this.detachAbort(waiter);
		if (waiter.signal?.aborted) {
			waiter.resolve(null);
			return;
		}
		waiter.resolve(this.createPressurePermit(waiter.key));
	}

	private evaluatePressure(forceFresh = false): void {
		while (this.pressureQueued.length > 0 && this.pressureQueued[0]!.signal?.aborted) {
			const aborted = this.pressureQueued.shift()!;
			this.detachAbort(aborted);
			aborted.resolve(null);
		}

		if (this.pressureQueued.length === 0) {
			this.clearPressureTimer();
			return;
		}

		const totalActive = this.running.size + this.pressureRunning.size;
		// Hard non-starving floor: when zero gated/pressure commands are running, admit head immediately (0ms delay).
		if (totalActive === 0) {
			this.admitPressureHead();
			if (this.pressureQueued.length > 0) {
				this.scheduleNextPressure(Math.max(1, this.config.warmupMs));
			} else {
				this.clearPressureTimer();
			}
			return;
		}

		// Staggered slow-start window across both fixed-slot and pressure channels so simultaneous heavy bursts never stampede.
		const lastAnyAdmit = Math.max(this.lastAdmitAt, this.lastPressureAdmitAt);
		const elapsed = this.now() - lastAnyAdmit;
		if (this.config.warmupMs > 0 && elapsed < this.config.warmupMs) {
			this.scheduleNextPressure(this.config.warmupMs - elapsed);
			return;
		}

		// Sample OS CPU + MemAvailable (reusing a recent post-admit sample within 250ms for same-burst arrivals,
		// while poll-timer wakeups always sample fresh so pressure drops are observed immediately).
		const now = this.now();
		const sample =
			!forceFresh &&
			this.lastSample &&
			this.lastSampleAt > 0 &&
			this.lastSampleAt >= lastAnyAdmit &&
			now - this.lastSampleAt < 250
				? this.lastSample
				: (() => {
						const fresh = this.sampleLoad();
						this.lastSample = fresh;
						this.lastSampleAt = now;
						return fresh;
					})();
		if (this.hasHeadroom(sample)) {
			this.admitPressureHead();
			if (this.pressureQueued.length > 0) {
				this.scheduleNextPressure(Math.max(1, this.config.warmupMs));
			} else {
				this.clearPressureTimer();
			}
			return;
		}

		// Under real CPU/memory pressure: hold in FIFO queue and re-probe periodically (and immediately on any release).
		this.scheduleNextPressure(this.config.pollMs);
	}

	private scheduleNextPressure(delayMs: number): void {
		this.clearPressureTimer();
		const waitMs = Math.max(1, Math.floor(delayMs));
		this.pressureTimer = setTimeout(() => {
			this.pressureTimer = undefined;
			this.evaluatePressure(true);
		}, waitMs);
		this.pressureTimer.unref?.();
	}

	private clearPressureTimer(): void {
		if (this.pressureTimer !== undefined) {
			clearTimeout(this.pressureTimer);
			this.pressureTimer = undefined;
		}
	}

	private removePressureWaiter(waiter: QueuedWaiter, result: GatePermit | null): void {
		const idx = this.pressureQueued.indexOf(waiter);
		if (idx < 0) return;
		this.pressureQueued.splice(idx, 1);
		this.detachAbort(waiter);
		waiter.resolve(result);
	}

	private admitHead(): void {
		const waiter = this.queued.shift();
		if (!waiter) return;
		this.detachAbort(waiter);
		if (waiter.signal?.aborted) {
			waiter.resolve(null);
			return;
		}
		waiter.resolve(this.createPermit(waiter.key));
	}

	/**
	 * Core staggered admission rule:
	 * - At most ONE queued gate is admitted per evaluation pass.
	 * - `running === 0` always starts the FIFO head immediately (non-starving floor).
	 * - `1 <= running < maxConcurrency` requires both `warmupMs` elapsed since last admission
	 *   and fresh OS headroom; after admitting 1 gate, any remaining queued items wait a fresh
	 *   `warmupMs` window so two gates never stampede into an idle machine simultaneously.
	 */
	private evaluate(): void {
		// Drop any already-aborted waiters at the head first.
		while (this.queued.length > 0 && this.queued[0]!.signal?.aborted) {
			const aborted = this.queued.shift()!;
			this.detachAbort(aborted);
			aborted.resolve(null);
		}

		if (this.queued.length === 0) {
			this.throttled = false;
			this.clearTimer();
			return;
		}

		// Hard non-starving floor: if nothing is executing, admit head immediately (0ms delay).
		if (this.running.size === 0) {
			this.admitHead();
			if (this.queued.length > 0) {
				this.scheduleNext(Math.max(1, this.config.warmupMs));
			} else {
				this.clearTimer();
			}
			return;
		}

		// Hard concurrency ceiling reached: wait for a running gate to release its permit.
		if (this.running.size >= this.config.maxConcurrency) {
			this.throttled = false;
			this.clearTimer();
			return;
		}

		// Staggered slow-start window across both fixed-slot and pressure channels so neither channel disturbs the other's CPU measurement window.
		const lastAnyAdmit = Math.max(this.lastAdmitAt, this.lastPressureAdmitAt);
		const elapsed = this.now() - lastAnyAdmit;
		if (this.config.warmupMs > 0 && elapsed < this.config.warmupMs) {
			this.throttled = false;
			this.scheduleNext(this.config.warmupMs - elapsed);
			return;
		}

		// Fresh load evaluation before admitting ONE more gate.
		const sample = this.sampleLoad();
		this.lastSample = sample;
		this.lastSampleAt = this.now();
		if (this.hasHeadroom(sample)) {
			this.admitHead();
			if (this.queued.length > 0 && this.running.size < this.config.maxConcurrency) {
				this.scheduleNext(Math.max(1, this.config.warmupMs));
			} else {
				this.clearTimer();
			}
			return;
		}

		// Host under pressure: hold in FIFO queue and re-probe periodically (and on any release).
		this.throttled = true;
		this.scheduleNext(this.config.pollMs);
	}

	private scheduleNext(delayMs: number): void {
		this.clearTimer();
		const waitMs = Math.max(1, Math.floor(delayMs));
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.evaluate();
		}, waitMs);
		this.timer.unref?.();
	}

	private clearTimer(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	private detachAbort(waiter: QueuedWaiter): void {
		if (waiter.signal && waiter.onAbort) {
			waiter.signal.removeEventListener("abort", waiter.onAbort);
			waiter.onAbort = undefined;
		}
	}

	private removeQueuedWaiter(waiter: QueuedWaiter, result: GatePermit | null): void {
		const idx = this.queued.indexOf(waiter);
		if (idx < 0) return;
		this.queued.splice(idx, 1);
		this.detachAbort(waiter);
		waiter.resolve(result);
	}
}
