import { describe, expect, it } from "vitest";
import { isLightweightBashCommand, wrapLowPriorityBashCommand } from "../../src/workflow/bash-admission.ts";
import { GateQueue, type SystemLoadSnapshot } from "../../src/workflow/gate-queue.js";

function makeLoad(overrides: Partial<SystemLoadSnapshot> = {}): SystemLoadSnapshot {
	return {
		cpuRatio: 0.2,
		availableMemRatio: 0.6,
		availableMemBytes: 8 * 1024 * 1024 * 1024,
		totalMemBytes: 16 * 1024 * 1024 * 1024,
		cpuCount: 8,
		...overrides,
	};
}

describe("isLightweightBashCommand", () => {
	it("fast-paths narrow deterministic POSIX file/text/metadata primitives and sleep", () => {
		expect(isLightweightBashCommand("")).toBe(true);
		expect(isLightweightBashCommand("   ")).toBe(true);
		expect(isLightweightBashCommand("pwd")).toBe(true);
		expect(isLightweightBashCommand("ls -la src/")).toBe(true);
		expect(isLightweightBashCommand("cat package.json | head -n 20")).toBe(true);
		expect(isLightweightBashCommand("mkdir -p tmp/a && cp a.txt tmp/a/ && mv tmp/a/a.txt tmp/a/b.txt")).toBe(true);
		expect(isLightweightBashCommand("wc -l src/index.ts | cut -d' ' -f1")).toBe(true);
		expect(isLightweightBashCommand("sleep 10")).toBe(true);
		expect(isLightweightBashCommand("FOO=1 BAR=2")).toBe(true);
		expect(isLightweightBashCommand("FOO=1 echo hello")).toBe(true);
		expect(isLightweightBashCommand("command -v node")).toBe(true);
		expect(isLightweightBashCommand("command -p ls -la")).toBe(true);
		expect(isLightweightBashCommand("env")).toBe(true);
		expect(isLightweightBashCommand("env LANG=C ls -1")).toBe(true);
	});

	it("fast-paths lightweight git metadata/index subcommands including leading git options", () => {
		expect(isLightweightBashCommand("git status --short")).toBe(true);
		expect(isLightweightBashCommand("git -C /repo diff --stat")).toBe(true);
		expect(isLightweightBashCommand("git -c core.quotepath=false log -n 5 --oneline")).toBe(true);
		expect(isLightweightBashCommand("git rev-parse HEAD")).toBe(true);
		expect(isLightweightBashCommand("git add -A && git commit -m 'save'")).toBe(true);
		expect(isLightweightBashCommand("env GIT_PAGER=cat git show HEAD --stat")).toBe(true);
	});

	it("routes builds, test runners, interpreters, unknown binaries, and heavy git commands to the pressure gate", () => {
		expect(isLightweightBashCommand("pnpm test")).toBe(false);
		expect(isLightweightBashCommand("vitest run test/workflow/")).toBe(false);
		expect(isLightweightBashCommand("tsc --noEmit")).toBe(false);
		expect(isLightweightBashCommand("node script.mjs")).toBe(false);
		expect(isLightweightBashCommand("python3 -m pytest")).toBe(false);
		expect(isLightweightBashCommand("cargo test")).toBe(false);
		expect(isLightweightBashCommand("make -j8")).toBe(false);
		expect(isLightweightBashCommand("rg pattern src/")).toBe(false);
		expect(isLightweightBashCommand("find . -name '*.ts'")).toBe(false);
		expect(isLightweightBashCommand("ls && pnpm typecheck")).toBe(false);
		expect(isLightweightBashCommand("env NODE_ENV=test pnpm test")).toBe(false);
		expect(isLightweightBashCommand("command pnpm test")).toBe(false);
		expect(isLightweightBashCommand("git clone https://example.com/repo.git")).toBe(false);
		expect(isLightweightBashCommand("git gc --aggressive")).toBe(false);
		expect(isLightweightBashCommand("git fsck")).toBe(false);
	});

	it("fails closed on loops, command/process substitutions, dynamic command basenames, and unbalanced quotes", () => {
		expect(isLightweightBashCommand("for f in *.ts; do cat \"$f\"; done")).toBe(false);
		expect(isLightweightBashCommand("while true; do sleep 1; done")).toBe(false);
		expect(isLightweightBashCommand("until false; do ls; done")).toBe(false);
		expect(isLightweightBashCommand("echo $(pnpm test)")).toBe(false);
		expect(isLightweightBashCommand("echo `node -v`")).toBe(false);
		expect(isLightweightBashCommand("cat <(node -v)")).toBe(false);
		expect(isLightweightBashCommand("$CMD --version")).toBe(false);
		expect(isLightweightBashCommand("env $CMD --version")).toBe(false);
		expect(isLightweightBashCommand("echo 'unterminated")).toBe(false);
	});
});

describe("wrapLowPriorityBashCommand", () => {
	it("wraps POSIX commands in nice -n 10 bash -c with safe single-quote escaping", () => {
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'pnpm test'",
		);
		expect(wrapLowPriorityBashCommand("node -e 'console.log(1)'", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'node -e '\\''console.log(1)'\\'''",
		);
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "darwin", hasNice: true, niceness: 15 })).toBe(
			"nice -n 15 bash -c 'pnpm test'",
		);
	});

	it("prefixes bwrap commands directly without introducing an extra subshell", () => {
		const cmd = "bwrap --ro-bind / / -- sh -c 'pnpm test'";
		expect(wrapLowPriorityBashCommand(cmd, { platform: "linux", hasNice: true })).toBe(`nice -n 10 ${cmd}`);
	});

	it("is idempotent and a no-op on win32, missing nice, or empty commands", () => {
		expect(wrapLowPriorityBashCommand("nice -n 10 bash -c 'pnpm test'", { platform: "linux", hasNice: true })).toBe(
			"nice -n 10 bash -c 'pnpm test'",
		);
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "win32", hasNice: true })).toBe("pnpm test");
		expect(wrapLowPriorityBashCommand("pnpm test", { platform: "linux", hasNice: false })).toBe("pnpm test");
		expect(wrapLowPriorityBashCommand("   ", { platform: "linux", hasNice: true })).toBe("   ");
	});
});

describe("GateQueue.acquirePressureGate", () => {
	it("always admits immediately when both channels are empty, even under heavy OS load", async () => {
		const nowMs = 1_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 500, pollMs: 50, maxCpuRatio: 0.8, minFreeMemRatio: 0.2 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.99, availableMemRatio: 0.02, availableMemBytes: 64 * 1024 * 1024 }),
			now: () => nowMs,
		});

		const permit = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(permit).not.toBeNull();
		expect(queue.pressureRunningCount).toBe(1);
		expect(queue.snapshot().runningCount).toBe(0);

		permit!.release();
		// Idempotent double-release.
		permit!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});

	it("does not consume fixed maxConcurrency slots reserved for { run } / bg_task", async () => {
		const nowMs = 1_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 0, pollMs: 50, maxCpuRatio: 0.9, minFreeMemRatio: 0.1 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.1, availableMemRatio: 0.7 }),
			now: () => nowMs,
		});

		// Hold 4 pressure leases (e.g. long-running low-CPU commands).
		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		const p2 = await queue.acquirePressureGate("bash:w2:bl-2");
		const p3 = await queue.acquirePressureGate("bash:w3:bl-3");
		const p4 = await queue.acquirePressureGate("bash:w4:bl-4");
		expect(queue.pressureRunningCount).toBe(4);
		expect(queue.snapshot().runningCount).toBe(0);

		// Fixed-slot callers still receive their full maxConcurrency = 2 slots immediately.
		const s1 = await queue.acquire("gate-1");
		const s2 = await queue.acquire("gate-2");
		expect(s1).not.toBeNull();
		expect(s2).not.toBeNull();
		expect(queue.snapshot().runningCount).toBe(2);

		p1!.release();
		p2!.release();
		p3!.release();
		p4!.release();
		s1!.release();
		s2!.release();
		expect(queue.pressureRunningCount).toBe(0);
		expect(queue.snapshot().runningCount).toBe(0);
	});

	it("staggers simultaneous pressure admissions by warmupMs and brakes under OS pressure until load drops or active permit releases", async () => {
		let nowMs = 10_000;
		let load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.6 });
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 120, pollMs: 25, maxCpuRatio: 0.85, minFreeMemRatio: 0.15 },
			sampleLoad: () => load,
			now: () => nowMs,
		});

		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(p1).not.toBeNull();

		// Immediately request a second command while within warmupMs AND under memory pressure.
		load = makeLoad({ cpuRatio: 0.2, availableMemRatio: 0.05, availableMemBytes: 256 * 1024 * 1024 });
		let p2Resolved = false;
		const p2Promise = queue.acquirePressureGate("bash:w2:bl-2").then((permit) => {
			p2Resolved = true;
			return permit;
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(p2Resolved).toBe(false);
		expect(queue.pressureQueuedCount).toBe(1);

		// Advance clock past warmupMs, still under memory pressure -> stays held.
		nowMs += 500;
		await new Promise((r) => setTimeout(r, 40));
		expect(p2Resolved).toBe(false);

		// Release p1 -> non-starving floor admits p2 immediately even while memory is still low.
		p1!.release();
		const p2 = await p2Promise;
		expect(p2).not.toBeNull();
		expect(queue.pressureRunningCount).toBe(1);
		expect(queue.pressureQueuedCount).toBe(0);

		p2!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});

	it("cancels waiting pressure requests cleanly on AbortSignal or clear()", async () => {
		const nowMs = 10_000;
		const queue = new GateQueue({
			config: { maxConcurrency: 2, warmupMs: 5_000, pollMs: 50 },
			sampleLoad: () => makeLoad({ cpuRatio: 0.95 }),
			now: () => nowMs,
		});

		const p1 = await queue.acquirePressureGate("bash:w1:bl-1");
		expect(p1).not.toBeNull();

		const ac = new AbortController();
		const p2Promise = queue.acquirePressureGate("bash:w2:bl-2", ac.signal);
		const p3Promise = queue.acquirePressureGate("bash:w3:bl-3");
		expect(queue.pressureQueuedCount).toBe(2);

		ac.abort();
		expect(await p2Promise).toBeNull();
		expect(queue.pressureQueuedCount).toBe(1);

		queue.clear();
		expect(await p3Promise).toBeNull();
		expect(queue.pressureQueuedCount).toBe(0);
		p1!.release();
		expect(queue.pressureRunningCount).toBe(0);
	});
});
