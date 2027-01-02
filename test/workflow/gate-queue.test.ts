import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeRawConfigs, patchConfigFile, pickConfig } from "../../src/project/config.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import { AcceptanceRunner } from "../../src/workflow/acceptance-runner.ts";
import {
	ADAPTIVE_PRESSURE_FAST_WARMUP_MS,
	computeCpuDeltaRatio,
	defaultGateMaxConcurrency,
	DEFAULT_GATE_QUEUE_MAX_SWAP_BYTES_PER_SEC,
	GateQueue,
	parseProcMemAvailableBytes,
	parseProcMemSwapRatio,
	parseProcStatCpuTicks,
	parseProcVmstatSwapPages,
	resolveGateQueueConfig,
	type GatePermit,
	type SystemLoadSnapshot,
} from "../../src/workflow/gate-queue.ts";
import { sandboxCommand, worktreeSandboxCommand } from "../../src/workflow/readonly.ts";

const GIB = 1024 * 1024 * 1024;

function makeLoad(overrides: Partial<SystemLoadSnapshot> = {}): SystemLoadSnapshot {
	const totalMemBytes = overrides.totalMemBytes ?? 16 * GIB;
	const availableMemRatio = overrides.availableMemRatio ?? 0.5;
	return {
		cpuRatio: overrides.cpuRatio ?? 0.2,
		availableMemRatio,
		availableMemBytes: overrides.availableMemBytes ?? Math.floor(totalMemBytes * availableMemRatio),
		totalMemBytes,
		cpuCount: overrides.cpuCount ?? 8,
	};
}

describe("GateQueue (domain-agnostic load-aware staggered FIFO scheduler)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("parses Linux /proc/meminfo MemAvailable and computes CPU tick deltas safely", () => {
		const meminfo = [
			"MemTotal:       16384000 kB",
			"MemFree:          512000 kB",
			"MemAvailable:    6144000 kB",
			"Buffers:          128000 kB",
		].join("\n");
		expect(parseProcMemAvailableBytes(meminfo)).toBe(6144000 * 1024);
		expect(parseProcMemAvailableBytes("MemFree: 100 kB\n")).toBeUndefined();

		expect(computeCpuDeltaRatio(undefined, { idle: 100, total: 200 })).toBeUndefined();
		expect(computeCpuDeltaRatio({ idle: 100, total: 200 }, { idle: 100, total: 200 })).toBeUndefined();
		expect(computeCpuDeltaRatio({ idle: 100, total: 200 }, { idle: 120, total: 300 })).toBeCloseTo(0.8, 5);
		expect(computeCpuDeltaRatio({ idle: 100, total: 200 }, { idle: 200, total: 300 })).toBeCloseTo(0, 5);
	});

	it("derives aggressive yet bounded defaults from CPU count and clamps user config", () => {
		expect(defaultGateMaxConcurrency(1)).toBe(1);
		expect(defaultGateMaxConcurrency(2)).toBe(1);
		expect(defaultGateMaxConcurrency(4)).toBe(3);
		expect(defaultGateMaxConcurrency(8)).toBe(6);
		expect(defaultGateMaxConcurrency(32)).toBe(6);

		const resolved = resolveGateQueueConfig({
			maxConcurrency: 99,
			maxCpuRatio: 1.5,
			minFreeMemRatio: 0.01,
			warmupMs: -10,
			pollMs: 5,
		}, 8);
		expect(resolved).toEqual({
			maxConcurrency: 32,
			maxCpuRatio: 0.99,
			minFreeMemRatio: 0.05,
			warmupMs: 0,
			pollMs: 50,
		});
		const fallbackDefault = resolveGateQueueConfig(undefined, 8);
		expect(fallbackDefault.maxConcurrency).toBe(6);
	});

	it("never launches 2+ gates simultaneously even on an idle host: enforces staggered warmup + fresh load evaluation", async () => {
		vi.useFakeTimers();
		let now = 10_000;
		let currentLoad = makeLoad({ cpuRatio: 0.05, availableMemRatio: 0.8 });
		const sampleCalls: number[] = [];
		let baselineResets = 0;

		const queue = new GateQueue({
			config: { maxConcurrency: 4, maxCpuRatio: 0.85, minFreeMemRatio: 0.15, warmupMs: 2_000, pollMs: 2_500 },
			sampleLoad: () => {
				sampleCalls.push(now);
				return currentLoad;
			},
			resetLoadBaseline: () => {
				baselineResets += 1;
			},
			now: () => now,
		});

		const started: string[] = [];
		const permits = new Map<string, GatePermit>();
		const enqueue = (key: string) =>
			queue.acquire(key).then((p) => {
				if (p) {
					started.push(key);
					permits.set(key, p);
				}
			});

		// 3 gates arrive at the exact same millisecond while the machine is idle.
		const p1 = enqueue("wf-1:gate");
		const p2 = enqueue("wf-2:gate");
		const p3 = enqueue("wf-3:gate");
		await Promise.resolve();

		// Strictly only Gate #1 starts immediately; Gate #2 & #3 wait for warmup evaluation.
		expect(started).toEqual(["wf-1:gate"]);
		expect(baselineResets).toBe(1);
		expect(sampleCalls).toEqual([]);
		expect(queue.queuePosition("wf-2:gate")).toBe(1);
		expect(queue.queuePosition("wf-3:gate")).toBe(2);

		// Halfway through warmup (1000ms): still only Gate #1 running.
		now += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(started).toEqual(["wf-1:gate"]);

		// Suppose Gate #1 ramped up gently (CPU 40%, RAM 55% free) by the 2000ms mark -> Gate #2 admitted, Gate #3 still staggered.
		currentLoad = makeLoad({ cpuRatio: 0.4, availableMemRatio: 0.55 });
		now += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(started).toEqual(["wf-1:gate", "wf-2:gate"]);
		expect(sampleCalls).toEqual([12_000]);
		expect(baselineResets).toBe(2);
		expect(queue.queuePosition("wf-3:gate")).toBe(1);

		// Now suppose Gate #1 + Gate #2 push CPU to 91% -> at 4000ms Gate #3 MUST stay queued (throttled)!
		currentLoad = makeLoad({ cpuRatio: 0.91, availableMemRatio: 0.5 });
		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(started).toEqual(["wf-1:gate", "wf-2:gate"]);
		expect(queue.snapshot().throttled).toBe(true);
		expect(queue.queuePosition("wf-3:gate")).toBe(1);

		// After pollMs (2500ms) load drops to 60% -> Gate #3 admitted!
		currentLoad = makeLoad({ cpuRatio: 0.6, availableMemRatio: 0.5 });
		now += 2_500;
		await vi.advanceTimersByTimeAsync(2_500);
		expect(started).toEqual(["wf-1:gate", "wf-2:gate", "wf-3:gate"]);
		expect(queue.snapshot().queuedCount).toBe(0);
		expect(queue.snapshot().throttled).toBe(false);

		for (const permit of permits.values()) permit.release();
		await Promise.all([p1, p2, p3]);
		expect(queue.snapshot().runningCount).toBe(0);
	});

	it("preserves strict FIFO sequential execution under sustained memory/CPU pressure without starving running=0", async () => {
		vi.useFakeTimers();
		let now = 1_000;
		// Host permanently saturated: 96% CPU and 5% free RAM.
		const saturated = makeLoad({ cpuRatio: 0.96, availableMemRatio: 0.05 });

		const queue = new GateQueue({
			config: { maxConcurrency: 4, maxCpuRatio: 0.85, minFreeMemRatio: 0.15, warmupMs: 500, pollMs: 500 },
			sampleLoad: () => saturated,
			now: () => now,
		});

		const order: string[] = [];
		const permits = new Map<string, GatePermit>();
		const launch = (key: string) =>
			queue.acquire(key).then((p) => {
				if (p) {
					order.push(key);
					permits.set(key, p);
				}
			});

		const p1 = launch("g1");
		const p2 = launch("g2");
		const p3 = launch("g3");
		await Promise.resolve();

		// Floor=1: g1 starts immediately despite 96% host CPU / 5% free RAM.
		expect(order).toEqual(["g1"]);

		// Advance past warmup + several polls: g2 and g3 stay queued while g1 runs.
		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(order).toEqual(["g1"]);
		expect(queue.snapshot().throttled).toBe(true);

		// Releasing g1 drops running to 0 -> g2 starts IMMEDIATELY in FIFO order!
		permits.get("g1")!.release();
		await Promise.resolve();
		expect(order).toEqual(["g1", "g2"]);
		expect(queue.queuePosition("g3")).toBe(1);

		// Releasing g2 starts g3 immediately.
		permits.get("g2")!.release();
		await Promise.resolve();
		expect(order).toEqual(["g1", "g2", "g3"]);

		permits.get("g3")!.release();
		await Promise.all([p1, p2, p3]);
		expect(queue.snapshot()).toMatchObject({ runningCount: 0, queuedCount: 0, throttled: false });
	});

	it("cancels queued gates cleanly on AbortSignal without spawning and handles duplicate-key permit releases safely", async () => {
		vi.useFakeTimers();
		const now = 5_000;
		const saturated = makeLoad({ cpuRatio: 0.95, availableMemRatio: 0.1 });
		const queue = new GateQueue({
			config: { maxConcurrency: 3, warmupMs: 500, pollMs: 500 },
			sampleLoad: () => saturated,
			now: () => now,
		});

		const c1 = new AbortController();
		const c2 = new AbortController();
		const c3 = new AbortController();
		const r1 = queue.acquire("same-key", c1.signal);
		const r2 = queue.acquire("cancel-me", c2.signal);
		const r3 = queue.acquire("same-key", c3.signal);

		const permit1 = await r1;
		expect(permit1).not.toBeNull();
		expect(queue.queuePosition("cancel-me")).toBe(1);
		expect(queue.queuePosition("same-key")).toBe(2);

		// Abort queued middle waiter -> resolves null immediately and promotes next waiter to position 1.
		c2.abort();
		expect(await r2).toBeNull();
		expect(queue.isQueued("cancel-me")).toBe(false);
		expect(queue.queuePosition("same-key")).toBe(1);

		// Release permit1 -> second waiter with identical key ("same-key") acquires its own distinct permit.
		permit1!.release();
		const permit3 = await r3;
		expect(permit3).not.toBeNull();
		expect(queue.snapshot().runningCount).toBe(1);

		// Double-releasing old permit1 must NOT remove permit3 from running!
		permit1!.release();
		expect(queue.snapshot().runningCount).toBe(1);

		permit3!.release();
		expect(queue.snapshot().runningCount).toBe(0);
		expect(queue.entries().size).toBe(0);
	});

	it("exposes live per-key running and queued timestamps and FIFO positions via entries()", async () => {
		vi.useFakeTimers();
		let now = 20_000;
		const saturated = makeLoad({ cpuRatio: 0.96, availableMemRatio: 0.05 });
		const queue = new GateQueue({
			config: { maxConcurrency: 3, warmupMs: 500, pollMs: 500 },
			sampleLoad: () => saturated,
			now: () => now,
		});

		const c2 = new AbortController();
		const r1 = queue.acquire("wf:a:test");
		now = 21_500;
		const r2 = queue.acquire("wf:b:test", c2.signal);
		now = 23_000;
		const r3 = queue.acquire("wf:c:test");

		const p1 = await r1;
		expect(queue.entries().get("wf:a:test")).toEqual({ status: "running", sinceAt: 20_000 });
		expect(queue.entries().get("wf:b:test")).toEqual({ status: "queued", position: 1, sinceAt: 21_500 });
		expect(queue.entries().get("wf:c:test")).toEqual({ status: "queued", position: 2, sinceAt: 23_000 });

		// Abort queued #1 -> #2 slides to position 1 keeping its original enqueuedAt.
		c2.abort();
		expect(await r2).toBeNull();
		expect(queue.entries().get("wf:b:test")).toBeUndefined();
		expect(queue.entries().get("wf:c:test")).toEqual({ status: "queued", position: 1, sinceAt: 23_000 });

		// Release p1 at now=28_000 -> wf:c:test transitions to running with fresh sinceAt=28_000.
		now = 28_000;
		p1!.release();
		const p3 = await r3;
		expect(queue.entries().get("wf:a:test")).toBeUndefined();
		expect(queue.entries().get("wf:c:test")).toEqual({ status: "running", sinceAt: 28_000 });

		p3!.release();
		expect(queue.entries().size).toBe(0);
	});

	it("AcceptanceRunner enforces FIFO queuing under high load, preserves wait() visibility while queued, and cancels queued gates without spawning", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-gate-queue-"));
		try {
			const paths = ordonPaths(dir);
			const orderLog = join(dir, "order.log");
			const cancelledMarker = join(dir, "should-not-exist.txt");

			const runner = new AcceptanceRunner({
				config: { maxConcurrency: 3, maxCpuRatio: 0.85, minFreeMemRatio: 0.15, warmupMs: 100, pollMs: 100 },
				sampleLoad: () => makeLoad({ cpuRatio: 0.95, availableMemRatio: 0.08 }),
			});

			const run1 = runner.runChecks({
				paths,
				taskId: "wf-1:gate",
				version: 1,
				owner: "boss",
				cwd: dir,
				checks: [`sleep 0.25 && echo g1 >> "${orderLog}"`],
				logTag: "gate",
			});
			const run2 = runner.runChecks({
				paths,
				taskId: "wf-2:gate",
				version: 1,
				owner: "boss",
				cwd: dir,
				checks: [`echo boom > "${cancelledMarker}"`],
				logTag: "gate",
			});
			const run3 = runner.runChecks({
				paths,
				taskId: "wf-3:gate",
				version: 1,
				owner: "m1",
				cwd: dir,
				checks: [`echo g3 >> "${orderLog}"`],
				logTag: "gate",
			});

			// All three are visible as active to wait() while #2 and #3 sit queued in FIFO order.
			expect(runner.isRunning("wf-1:gate")).toBe(true);
			expect(runner.isRunning("wf-2:gate")).toBe(true);
			expect(runner.isRunning("wf-3:gate")).toBe(true);
			expect(runner.hasRunningForOwner("m1")).toBe(true);
			expect(runner.isQueued("wf-1:gate")).toBe(false);
			expect(runner.queuePosition("wf-2:gate")).toBe(1);
			expect(runner.queuePosition("wf-3:gate")).toBe(2);

			// Cancel #2 while queued -> aborts immediately without spawning its command and promotes #3.
			expect(runner.cancel("wf-2:gate")).toBe(true);
			const res2 = await run2;
			expect(res2.aborted).toBe(true);
			expect(existsSync(cancelledMarker)).toBe(false);
			expect(runner.queuePosition("wf-3:gate")).toBe(1);

			const [res1, res3] = await Promise.all([run1, run3]);
			expect(res1.ok).toBe(true);
			expect(res3.ok).toBe(true);
			expect(existsSync(cancelledMarker)).toBe(false);
			expect(readFileSync(orderLog, "utf8").trim().split("\n")).toEqual(["g1", "g3"]);
			expect(runner.gateQueueSnapshot()).toMatchObject({ runningCount: 0, queuedCount: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("OrdonConfig parses, merges, and patches gateQueue settings with bounds validation", () => {
		const merged = mergeRawConfigs(
			{ gateQueue: { maxConcurrency: 2, maxCpuRatio: 0.7, warmupMs: 1500 } },
			{ gateQueue: { maxCpuRatio: 0.88, minFreeMemRatio: 0.12, pollMs: 1000, warmupMs: null } },
		);
		const parsed = pickConfig(merged, "config.json");
		expect(parsed.gateQueue).toEqual({
			maxConcurrency: 2,
			maxCpuRatio: 0.88,
			minFreeMemRatio: 0.12,
			pollMs: 1000,
		});

		const dir = mkdtempSync(join(tmpdir(), "ordon-gate-cfg-"));
		try {
			const cfgPath = join(dir, "config.json");
			patchConfigFile(cfgPath, {
				gateQueue: { maxConcurrency: 1, maxCpuRatio: 0.9, warmupMs: 3000 },
			});
			const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
			expect(saved.gateQueue).toEqual({ maxConcurrency: 1, maxCpuRatio: 0.9, warmupMs: 3000 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parses Linux /proc/stat (counting iowait/softirq as busy), /proc/vmstat swap pages, and RAM-aware defaultGateMaxConcurrency", () => {
		const stat1 = "cpu  100 0 50 800 30 0 20 0 0 0\ncpu0 50 0 25 400 15 0 10 0 0 0\n";
		const stat2 = "cpu  110 0 70 820 130 0 70 0 0 0\n";
		const t1 = parseProcStatCpuTicks(stat1);
		const t2 = parseProcStatCpuTicks(stat2);
		expect(t1).toEqual({ idle: 800, total: 1000 });
		expect(t2).toEqual({ idle: 820, total: 1200 });
		// Delta total=200, idle=20 -> busy=180 (includes +100 iowait and +50 softirq) -> 0.90!
		expect(computeCpuDeltaRatio(t1, t2!)).toBeCloseTo(0.9, 5);

		expect(parseProcVmstatSwapPages("nr_free_pages 123\npswpin 400\npswpout 1200\n")).toEqual({
			pswpin: 400,
			pswpout: 1200,
		});
		expect(parseProcMemSwapRatio("SwapTotal: 8000000 kB\nSwapFree: 2000000 kB\n")).toBeCloseTo(0.75, 5);

		// RAM-aware defaultGateMaxConcurrency keeps 24 GiB hosts conservative even with 16+ CPU cores.
		expect(defaultGateMaxConcurrency(16, 8 * GIB)).toBe(1);
		expect(defaultGateMaxConcurrency(16, 16 * GIB)).toBe(2);
		expect(defaultGateMaxConcurrency(16, 24 * GIB)).toBe(4);
		expect(defaultGateMaxConcurrency(16, 48 * GIB)).toBe(6);
	});

	it("reserves startup memory for recently admitted tasks to prevent slow-ramp bursts and brakes immediately on swap thrashing", async () => {
		vi.useFakeTimers();
		let now = 10_000;
		const pressureNotices: SystemLoadSnapshot[] = [];
		// 24 GiB host with 6.0 GiB MemAvailable (25% free >= 20% threshold), low CPU, zero swap initially.
		let currentLoad: SystemLoadSnapshot = {
			cpuRatio: 0.25,
			availableMemBytes: 6 * GIB,
			availableMemRatio: 6 / 24,
			totalMemBytes: 24 * GIB,
			cpuCount: 16,
			swapBytesPerSec: 0,
		};

		const queue = new GateQueue({
			config: { maxConcurrency: 6, maxCpuRatio: 0.75, minFreeMemRatio: 0.2, warmupMs: 2_000, pollMs: 2_000 },
			startupMemReserveBytes: 1.5 * GIB,
			sampleLoad: () => currentLoad,
			onMemoryPressure: (s) => pressureNotices.push(s),
			now: () => now,
		});

		const started: string[] = [];
		const permits = new Map<string, GatePermit>();
		const enqueuePressure = (key: string) =>
			queue.acquirePressureGate(key).then((p) => {
				if (p) {
					started.push(key);
					permits.set(key, p);
				}
			});

		// Burst of 3 heavy bash commands arrives together.
		const p1 = enqueuePressure("b1");
		const p2 = enqueuePressure("b2");
		const p3 = enqueuePressure("b3");
		await Promise.resolve();
		expect(started).toEqual(["b1"]);

		// After warmup (2s), b1 is still inside its 8s startup reservation window (reserves 1.5 GiB).
		// Effective available RAM = 6.0 - 1.5 = 4.5 GiB < 20% of 24 GiB (4.8 GiB) -> b2 MUST wait instead of stampeding!
		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(started).toEqual(["b1"]);
		expect(pressureNotices.length).toBe(1);

		// Once b1 finishes and releases its permit, its reservation drops to 0 and b2 starts immediately!
		permits.get("b1")!.release();
		await Promise.resolve();
		expect(started).toEqual(["b1", "b2"]);

		// Now raise available RAM to 14 GiB (plenty) BUT simulate swap thrashing (10 MiB/s > 2 MiB/s threshold):
		// b3 MUST still brake on swap I/O!
		currentLoad = {
			cpuRatio: 0.2,
			availableMemBytes: 14 * GIB,
			availableMemRatio: 14 / 24,
			totalMemBytes: 24 * GIB,
			cpuCount: 16,
			swapBytesPerSec: DEFAULT_GATE_QUEUE_MAX_SWAP_BYTES_PER_SEC * 5,
		};
		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(started).toEqual(["b1", "b2"]);

		// When swap I/O subsides, b3 is admitted cleanly.
		currentLoad = { ...currentLoad, swapBytesPerSec: 0 };
		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(started).toEqual(["b1", "b2", "b3"]);

		permits.get("b2")!.release();
		permits.get("b3")!.release();
		await Promise.all([p1, p2, p3]);
	});

	it("shares the non-starving floor across fixed-slot and pressure channels so { run } gates do not dogpile on busy bash commands", async () => {
		vi.useFakeTimers();
		let now = 5_000;
		const saturated = makeLoad({ cpuRatio: 0.9, availableMemRatio: 0.1 });
		const queue = new GateQueue({
			config: { maxConcurrency: 4, maxCpuRatio: 0.75, minFreeMemRatio: 0.2, warmupMs: 1_000, pollMs: 1_000 },
			sampleLoad: () => saturated,
			now: () => now,
		});

		const bashPermit = await queue.acquirePressureGate("bash:1");
		expect(bashPermit).not.toBeNull();

		// Host is saturated while bash:1 is running: tryAcquireImmediate and acquire must wait instead of piling on.
		expect(queue.tryAcquireImmediate("run:1")).toBeUndefined();
		let runStarted = false;
		const runPromise = queue.acquire("run:1").then((p) => {
			if (p) runStarted = true;
			return p;
		});
		await Promise.resolve();
		expect(runStarted).toBe(false);

		now += 2_000;
		await vi.advanceTimersByTimeAsync(2_000);
		expect(runStarted).toBe(false);

		// Once bash:1 finishes, totalActive drops to 0 and run:1 starts immediately.
		bashPermit!.release();
		const runPermit = await runPromise;
		expect(runStarted).toBe(true);
		runPermit!.release();
	});

	it("emits --size before --tmpfs /tmp in bwrap sandbox commands when tmpfsSizeBytes is set", () => {
		if (process.platform !== "linux") return;
		const roArgv = sandboxCommand("true", "/", { tmpfsSizeBytes: 256 * 1024 * 1024 });
		if (roArgv) {
			const idx = roArgv.findIndex((a, i) => a === "--tmpfs" && roArgv[i + 1] === "/tmp");
			expect(idx).toBeGreaterThanOrEqual(2);
			expect(roArgv.slice(idx - 2, idx + 2)).toEqual(["--size", String(256 * 1024 * 1024), "--tmpfs", "/tmp"]);
		}
		const wtArgv = worktreeSandboxCommand("true", process.cwd(), { tmpfsSizeBytes: 128 * 1024 * 1024 });
		if (wtArgv) {
			const idx = wtArgv.findIndex((a, i) => a === "--tmpfs" && wtArgv[i + 1] === "/tmp");
			expect(idx).toBeGreaterThanOrEqual(2);
			expect(wtArgv.slice(idx - 2, idx + 2)).toEqual(["--size", String(128 * 1024 * 1024), "--tmpfs", "/tmp"]);
		}
	});

	it("adapts pressure-channel stagger and provisional memory reserve from observed OS load so 30+ lightweight tasks admit rapidly while heavy RAM drops brake automatically", async () => {
		vi.useFakeTimers();
		let now = 10_000;
		// 24 GiB host with 11 GiB MemAvailable (~45.8% free, well above 20% floor) and 15% CPU.
		let currentLoad: SystemLoadSnapshot = {
			cpuRatio: 0.15,
			availableMemBytes: 11 * GIB,
			availableMemRatio: 11 / 24,
			totalMemBytes: 24 * GIB,
			cpuCount: 16,
			swapBytesPerSec: 0,
		};

		// Default adaptive queue (no explicit warmupMs or startupMemReserveBytes).
		const queue = new GateQueue({
			sampleLoad: () => currentLoad,
			now: () => now,
		});

		const permits: GatePermit[] = [];
		const enqueueBatch = (count: number, prefix: string) =>
			Array.from({ length: count }, (_, idx) =>
				queue.acquirePressureGate(`${prefix}-${idx + 1}`).then((p) => {
					if (p) permits.push(p);
					return p;
				}),
			);

		// Enqueue 20 simultaneous lightweight tasks (e.g. parallel translation/research scripts with negligible RAM drop):
		// Instead of stalling 20 * 3s = 60s and false-locking after 4 tasks (4 * 1.5 GiB = 6 GiB phantom reserve),
		// all 20 tasks admit within ~2.4s at ADAPTIVE_PRESSURE_FAST_WARMUP_MS (120ms) intervals!
		const batchPromises = enqueueBatch(20, "light");
		await Promise.resolve();
		expect(permits.length).toBe(1);

		for (let step = 0; step < 20 && permits.length < 20; step += 1) {
			now += ADAPTIVE_PRESSURE_FAST_WARMUP_MS;
			await vi.advanceTimersByTimeAsync(ADAPTIVE_PRESSURE_FAST_WARMUP_MS);
		}
		expect(permits.length).toBe(20);
		await Promise.all(batchPromises);
		for (const p of permits.splice(0)) p.release();

		// Now simulate a heavy build/compiler burst where Task #1 drops MemAvailable from 7.0 GiB -> 5.6 GiB (-1.4 GiB):
		// The observed-drop envelope immediately expands to 1.4 GiB and stretches stagger to full 3000ms, braking Task #3 before MemAvailable crosses the 4.8 GiB (20%) floor!
		currentLoad = {
			cpuRatio: 0.4,
			availableMemBytes: 7 * GIB,
			availableMemRatio: 7 / 24,
			totalMemBytes: 24 * GIB,
			cpuCount: 16,
			swapBytesPerSec: 0,
		};
		const heavyStarted: string[] = [];
		const heavyPermits = new Map<string, GatePermit>();
		const h1 = queue.acquirePressureGate("heavy-1").then((p) => {
			if (p) {
				heavyStarted.push("heavy-1");
				heavyPermits.set("heavy-1", p);
			}
		});
		const h2 = queue.acquirePressureGate("heavy-2").then((p) => {
			if (p) {
				heavyStarted.push("heavy-2");
				heavyPermits.set("heavy-2", p);
			}
		});
		const h3 = queue.acquirePressureGate("heavy-3").then((p) => {
			if (p) {
				heavyStarted.push("heavy-3");
				heavyPermits.set("heavy-3", p);
			}
		});
		await Promise.resolve();
		expect(heavyStarted).toEqual(["heavy-1"]);

		// Heavy-1 consumes 1.4 GiB (7.0 -> 5.6 GiB) and raises CPU to 0.55.
		currentLoad = {
			cpuRatio: 0.55,
			availableMemBytes: 5.6 * GIB,
			availableMemRatio: 5.6 / 24,
			totalMemBytes: 24 * GIB,
			cpuCount: 16,
			swapBytesPerSec: 0,
		};
		// At 450ms (moderate stagger before the 1.4 GiB drop is sampled): sample observes the 1.4 GiB drop!
		// Effective available = 5.6 - 1.4 (heavy-1 still in startup window) = 4.2 GiB < 4.8 GiB (20%) -> heavy-2 MUST brake!
		now += 450;
		await vi.advanceTimersByTimeAsync(450);
		expect(heavyStarted).toEqual(["heavy-1"]);

		// Even 3s later while heavy-1 is still ramping, heavy-2 and heavy-3 remain safely held.
		now += 3_000;
		await vi.advanceTimersByTimeAsync(3_000);
		expect(heavyStarted).toEqual(["heavy-1"]);

		for (const p of heavyPermits.values()) p.release();
		queue.clear();
		await Promise.all([h1, h2, h3]);
	});

	it("brakes multi-second slow-ramping compiler bursts across 120ms micro-staggers and preserves full warmupMs after active fixed-slot launches", async () => {
		vi.useFakeTimers();
		let now = 20_000;
		const initialAvail = 6.0 * GIB;
		const totalMem = 16 * GIB; // 20% floor = 3.2 GiB
		const activeSlowStarts: number[] = [];

		// Realistic slow-ramp simulator: each admitted heavy process ramps linearly at 700 MiB/sec up to 1.4 GiB over 2.0s
		// (only ~84 MiB at t+120ms, which previously slipped under the 192 MiB single-step floor!).
		const computeLoad = (): SystemLoadSnapshot => {
			let consumed = 0;
			for (const startedAt of activeSlowStarts) {
				const ageSec = Math.max(0, (now - startedAt) / 1_000);
				consumed += Math.min(1.4 * GIB, ageSec * 0.7 * GIB);
			}
			const avail = Math.max(0.5 * GIB, initialAvail - consumed);
			return {
				cpuRatio: Math.min(0.7, 0.15 + activeSlowStarts.length * 0.05),
				availableMemBytes: avail,
				availableMemRatio: avail / totalMem,
				totalMemBytes: totalMem,
				cpuCount: 16,
				swapBytesPerSec: 0,
			};
		};

		const queue = new GateQueue({
			sampleLoad: computeLoad,
			now: () => now,
		});

		const admitted: GatePermit[] = [];
		const burst = Array.from({ length: 10 }, (_, idx) =>
			queue.acquirePressureGate(`tsc-${idx + 1}`).then((p) => {
				if (p) {
					activeSlowStarts.push(now);
					admitted.push(p);
				}
				return p;
			}),
		);
		await Promise.resolve();
		expect(admitted.length).toBe(1);

		// Advance 2.5 seconds in 50ms ticks: cumulative wave drop MUST stretch stagger and brake before admitting all 10 compilers into OOM!
		for (let step = 0; step < 50; step += 1) {
			now += 50;
			await vi.advanceTimersByTimeAsync(50);
		}
		expect(admitted.length).toBeLessThanOrEqual(4);
		expect(computeLoad().availableMemBytes).toBeGreaterThan(0.5 * GIB);

		queue.clear();
		await Promise.all(burst);

		// Verify an active fixed-slot (`acquire`) task holds subsequent `acquirePressureGate` calls for full `warmupMs` (3000ms),
		// and releases immediately if the fixed-slot task finishes early.
		activeSlowStarts.length = 0;
		const fixedPermit = await queue.acquire("bg:typecheck");
		expect(fixedPermit).not.toBeNull();
		let pressureAdmitted = false;
		const pWait = queue.acquirePressureGate("member:bash").then((p) => {
			if (p) pressureAdmitted = true;
			return p;
		});
		await Promise.resolve();
		now += 500;
		await vi.advanceTimersByTimeAsync(500);
		expect(pressureAdmitted, "active fixed-slot launch must protect its 3s warmup window against 120ms pressure admission").toBe(false);

		fixedPermit!.release();
		await Promise.resolve();
		expect(pressureAdmitted, "releasing the fixed-slot permit must admit the waiting pressure gate immediately").toBe(true);
		const pResolved = await pWait;
		pResolved?.release();
	});
});
