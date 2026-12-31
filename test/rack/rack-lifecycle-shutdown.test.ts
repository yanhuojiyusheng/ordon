import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { type FakeTimer, poolState, rackState } from "./_rack-internals.ts";

describe("rack-shutdown-close", () => {
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

	async function until(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await sleep(20);
		}
		return predicate();
	}

	it("rack shutdown frame drains a wedged stdout pipe before exiting and still replies", { timeout: 30_000 }, async (ctx) => {
		if (process.platform === "win32") ctx.skip("win32 named pipes have different backpressure semantics than POSIX non-blocking pipes");
		const dir = mkdtempSync(join(tmpdir(), "ordon-rack-shutdown-flush-"));
		const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")], {
			cwd: dir,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const frames: unknown[] = [];
		let buffer = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) {
					try {
						frames.push(JSON.parse(line));
					} catch {
						frames.push({ unparsed: line.slice(0, 200) });
					}
				}
				index = buffer.indexOf("\n");
			}
		});
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			proc.once("exit", (code, signal) => resolve({ code, signal }));
		});
		const writeAndDrain = (text: string): Promise<void> =>
			new Promise((resolve) => {
				if (proc.stdin.destroyed || proc.stdin.writableEnded) {
					resolve();
					return;
				}
				if (proc.stdin.write(text)) {
					resolve();
					return;
				}
				const done = (): void => {
					proc.stdin.off("drain", done);
					proc.stdin.off("error", done);
					proc.stdin.off("close", done);
					resolve();
				};
				proc.stdin.once("drain", done);
				proc.stdin.once("error", done);
				proc.stdin.once("close", done);
			});

		try {
			proc.stdin.write(`${JSON.stringify({ id: "boot", type: "hello" })}\n`);
			expect(await until(() => frames.some((f) => (f as { id?: string }).id === "boot")), "rack must boot and answer hello").toBe(true);

			// Pause this side's stdout consumer: the child's stdout pipe fills, so its shutdown reply stays queued in the writable buffer.
			proc.stdout.pause();
			const idPad = "0".repeat(200);
			for (let batch = 0; batch < 40; batch += 1) {
				let payload = "";
				for (let i = 0; i < 100; i += 1) {
					payload += `${JSON.stringify({ id: `fill-${batch}-${i}-${idPad}`, type: "hello" })}\n`;
				}
				await writeAndDrain(payload);
			}
			await sleep(200);

			proc.stdin.write(`${JSON.stringify({ id: "shutdown-flush", type: "shutdown" })}\n`);
			const exitedBeforeDrain = await Promise.race([exit.then(() => true), sleep(400).then(() => false)]);
			expect(exitedBeforeDrain, "shutdown must wait for stdout to drain (or the bounded deadline), not exit with a full pipe").toBe(false);

			proc.stdout.resume();
			expect(
				await until(() => frames.some((f) => (f as { id?: string }).id === "shutdown-flush")),
				"the shutdown reply must reach stdout after the pipe drains",
			).toBe(true);
			const reply = frames.find((f) => (f as { id?: string }).id === "shutdown-flush") as { ok?: boolean; type?: string };
			expect(reply.type).toBe("reply");
			expect(reply.ok).toBe(true);

			const result = await Promise.race([exit, sleep(10_000).then(() => undefined)]);
			expect(result?.code, `a clean shutdown exits zero: ${JSON.stringify(result)}`).toBe(0);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			proc.stdout.removeAllListeners();
			proc.stdin.destroy();
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	it("rack shutdown frame flushes a sub-highWaterMark pending stdout buffer without waiting for the bounded deadline", { timeout: 20_000 }, async () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-rack-shutdown-small-buffer-"));
		// Raise the child's stdout high-water mark so the queued buffer is deterministically below it: every write returns true
		// and Node never emits `drain`, regardless of how much the OS pipe and the parent's paused reader happen to absorb.
		const highWaterMarkPreload = `data:text/javascript,${encodeURIComponent("process.stdout._writableState.highWaterMark = 10_000_000;")}`;
		const proc = spawn(
			process.execPath,
			["--import", highWaterMarkPreload, "--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")],
			{
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		const frames: unknown[] = [];
		let buffer = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) {
					try {
						frames.push(JSON.parse(line));
					} catch {
						frames.push({ unparsed: line.slice(0, 200) });
					}
				}
				index = buffer.indexOf("\n");
			}
		});
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			proc.once("exit", (code, signal) => resolve({ code, signal }));
		});

		try {
			proc.stdin.write(`${JSON.stringify({ id: "boot", type: "hello" })}\n`);
			expect(await until(() => frames.some((f) => (f as { id?: string }).id === "boot")), "rack must boot and answer hello").toBe(true);

			// Leave a pending buffer below the raised high-water mark on the child's stdout: far more replies than the OS pipe plus
			// the parent's paused reader can absorb, so `writableLength > 0`, yet `write()` still returns true and no `drain` fires.
			proc.stdout.pause();
			const idPad = "0".repeat(200);
			for (let i = 0; i < 1200; i += 1) {
				proc.stdin.write(`${JSON.stringify({ id: `small-${i}-${idPad}`, type: "hello" })}\n`);
			}
			await sleep(500);

			proc.stdin.write(`${JSON.stringify({ id: "shutdown-small", type: "shutdown" })}\n`);
			expect(await Promise.race([exit.then(() => true), sleep(300).then(() => false)]), "shutdown must wait for the pending stdout buffer below the high-water mark").toBe(false);

			const resumedAt = Date.now();
			proc.stdout.resume();
			expect(
				await until(() => frames.some((f) => (f as { id?: string }).id === "shutdown-small")),
				"the shutdown reply must reach stdout after the pipe drains",
			).toBe(true);
			const reply = frames.find((f) => (f as { id?: string }).id === "shutdown-small") as { ok?: boolean; type?: string };
			expect(reply.type).toBe("reply");
			expect(reply.ok).toBe(true);

			const result = await Promise.race([exit, sleep(3_000).then(() => undefined)]);
			expect(result, "a pending buffer below the high-water mark must not wait for the 5s bounded shutdown deadline").toBeDefined();
			expect(Date.now() - resumedAt, "shutdown should exit promptly once stdout drains").toBeLessThan(3_000);
			expect(result?.code, `a clean shutdown exits zero: ${JSON.stringify(result)}`).toBe(0);
		} finally {
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			proc.stdout.removeAllListeners();
			proc.stdin.destroy();
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});

describe("shutdown-timeout-cleanup", () => {
	/** Private shutdown state inspected by these regression cases (no public accessor exists for pipe backpressure or RPC ownership). */
	type ShutdownProbe = {
		child?: ChildProcess;
		stdinBacklog: Array<{ line: string; onError: (error: Error) => void; isLive: () => boolean }>;
		stdinBacklogChars: number;
		stdinGate?: Promise<void>;
		rpcOwners: Map<string, ChildProcess>;
		staleReplyWarned: boolean;
		killChildTree(child: ChildProcess | undefined): void;
	};

	type FakeChild = {
		child: ChildProcess;
		stdinEnded: boolean;
		exitListener(): boolean;
	};

	/** A live-looking fake child whose `exit` event can be triggered explicitly (or synchronously from `stdin.end`). */
	function fakeChild(exitOnStdinEnd: boolean): FakeChild {
		let exitListener: (() => void) | undefined;
		const fake = {
			pid: 2_147_483_000,
			exitCode: null,
			signalCode: null,
			kill: () => true,
			stdin: {
				writableEnded: false,
				end: () => {
					fake.stdin.writableEnded = true;
					if (exitOnStdinEnd) emitExit();
				},
			},
			once: (event: string, listener: () => void) => {
				if (event === "exit") exitListener = listener;
				return fake;
			},
			off: (event: string, listener: () => void) => {
				if (event === "exit" && exitListener === listener) exitListener = undefined;
				return fake;
			},
		};
		const emitExit = (): void => {
			const listener = exitListener;
			exitListener = undefined;
			listener?.();
		};
		return {
			child: fake as unknown as ChildProcess,
			get stdinEnded() {
				return fake.stdin.writableEnded;
			},
			exitListener: () => exitListener !== undefined,
		};
	}

	function seedBusyState(probe: ShutdownProbe, child: ChildProcess): void {
		probe.stdinBacklog = [{ line: '{"type":"prompt"}\n', onError: () => undefined, isLive: () => true }];
		probe.stdinBacklogChars = 19;
		probe.stdinGate = Promise.resolve();
		probe.rpcOwners.set("rpc-1", child);
		probe.staleReplyWarned = true;
	}

	function expectStateReset(probe: ShutdownProbe): void {
		expect(probe.child, "shutdown must clear this.child even when waiting for exit rejects").toBeUndefined();
		expect(probe.stdinBacklog, "shutdown must drop queued stdin frames").toEqual([]);
		expect(probe.stdinBacklogChars, "shutdown must reset the queued byte count").toBe(0);
		expect(probe.stdinGate, "shutdown must release the stdin drain gate").toBeUndefined();
		expect(probe.rpcOwners.size, "shutdown must clear per-generation RPC owners").toBe(0);
		expect(probe.staleReplyWarned, "shutdown must reset the stale-reply warning flag for a new generation").toBe(false);
	}

	function installFakeTimers(): { timers: FakeTimer[]; restore(): void; fire(timer: FakeTimer | undefined): void } {
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		const timerHost = globalThis as { setTimeout: unknown; clearTimeout: unknown };
		const timers: FakeTimer[] = [];
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown) => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;
		return {
			timers,
			restore: () => {
				timerHost.setTimeout = realSetTimeout;
				timerHost.clearTimeout = realClearTimeout;
			},
			fire: (timer) => {
				if (!timer || timer.cleared) throw new Error("expected a live shutdown timer");
				timer.fn?.(...(timer.args ?? []));
			},
		};
	}

	it("shutdown: a timed-out exit still clears the child reference, stdin backpressure and RPC ownership", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-shutdown-timeout-"));
		const clock = installFakeTimers();
		try {
			const rack = new RackProcess("rack-shutdown-timeout", dir);
			const probe = rack as unknown as ShutdownProbe;
			const fake = fakeChild(false);
			probe.child = fake.child;
			seedBusyState(probe, fake.child);
			let killed = 0;
			probe.killChildTree = () => {
				killed += 1;
			};

			const shutdown = rack.shutdown();
			const force = clock.timers.find((timer) => timer.ms === 2_000);
			const deadline = clock.timers.find((timer) => timer.ms === 4_000);
			expect(force, "shutdown must arm the 2s force-kill timer").toBeTruthy();
			expect(deadline, "shutdown must arm the 4s exit deadline").toBeTruthy();
			expect(fake.stdinEnded, "shutdown must send the graceful shutdown frame first").toBe(true);

			clock.fire(force);
			expect(killed, "the force timer must still kill the child tree").toBe(1);
			clock.fire(deadline);

			const error = await shutdown.catch((err) => err);
			expect(error instanceof Error, "the exit deadline must reject shutdown").toBeTruthy();
			expectStateReset(probe);
			expect(fake.exitListener(), "the deadline must remove its exit listener before rejecting").toBe(false);

			const timerCount = clock.timers.length;
			await expect(rack.shutdown(), "a repeated shutdown must stay safe after the timed-out cleanup").resolves.toBeUndefined();
			expect(clock.timers.length, "a repeated shutdown must not arm new timers").toBe(timerCount);
			expectStateReset(probe);
		} finally {
			clock.restore();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("shutdown: the normal exit path keeps its cleanup order and remains idempotent", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ordon-shutdown-normal-"));
		const clock = installFakeTimers();
		try {
			const rack = new RackProcess("rack-shutdown-normal", dir);
			const probe = rack as unknown as ShutdownProbe;
			const fake = fakeChild(true);
			probe.child = fake.child;
			seedBusyState(probe, fake.child);
			let killed = 0;
			probe.killChildTree = () => {
				killed += 1;
			};

			await expect(rack.shutdown()).resolves.toBeUndefined();
			expect(killed, "a graceful exit must not force-kill the child tree").toBe(0);
			expect(clock.timers.every((timer) => timer.cleared), "a graceful exit must clear both shutdown timers").toBe(true);
			expect(fake.exitListener(), "a graceful exit must consume the exit listener").toBe(false);
			expectStateReset(probe);
			expect(fake.stdinEnded, "normal shutdown must send the graceful shutdown frame").toBe(true);

			const timerCount = clock.timers.length;
			await expect(rack.shutdown()).resolves.toBeUndefined();
			expect(clock.timers.length, "a repeated shutdown must not arm new timers").toBe(timerCount);
			expectStateReset(probe);
		} finally {
			clock.restore();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("release-timeout-respawn-cwd", () => {
	/**
	 * Regression for Wade Bug1: after a `release-dir` timeout hard-kills the wedged rack, the automatic respawn replay
	 * must not send a `spawn` frame with the already-released worktree as `cwd` (ghost shared lock + subsequent tasks
	 * running in the old directory). The pool must clear the member directory registration BEFORE triggering the crash
	 * respawn, and the pool/rack directory views must stay consistent afterwards.
	 */

	type Frame = { type?: string; name?: string; cwd?: string; worktreeLock?: string };

	interface RackProbe {
		send(frame: Frame, timeoutMs?: number, label?: string): Promise<unknown>;
		ensure(): void;
		dirs: Map<string, { cwd: string; worktreeLock?: string }>;
	}

	class FakeChild extends EventEmitter {
		exitCode: number | null = null;
		signalCode: string | null = null;
		stdout = { destroy() {} };
		stderr = { destroy() {} };
		stdin = { write: () => true, end: () => undefined, writableEnded: false };
		kill(): boolean {
			this.emit("exit", null, "SIGKILL");
			return true;
		}
	}

	const flush = async (): Promise<void> => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
	};

	it("release-dir timeout: respawn replay sends the main cwd, never the released worktree", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-release-timeout-")));
		const wtOld = join(dir, "worktree-old");
		const lockFile = join(dir, "worktree-old.lock");
		const wtOther = join(dir, "worktree-other");
		const lockOther = join(dir, "worktree-other.lock");
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const rack = new RackProcess("rack-1", dir);
		const probe = rack as unknown as RackProbe;
		const frames: Frame[] = [];
		try {
			poolState(pool).racks.set("rack-1", rack);
			poolState(pool).memberRack.set("w1", "rack-1");
			poolState(pool).memberDirs.set("w1", { cwd: wtOld, worktreeLock: lockFile });
			rack.assign("w1");
			rack.rememberSession("w1", join(dir, "sessions", "w1.jsonl"));
			rack.assign("w2");
			rack.rememberSession("w2", join(dir, "sessions", "w2.jsonl"));
			rackState(rack).spawned.add("w1");
			rackState(rack).spawned.add("w2");
			probe.dirs.set("w1", { cwd: wtOld, worktreeLock: lockFile });
			probe.dirs.set("w2", { cwd: wtOther, worktreeLock: lockOther });
			rackState(rack).child = new FakeChild() as never;

			probe.send = async (frame) => {
				if (frame.type === "release-dir") {
					throw new Error("rack rack-1: timeout on release-dir after 15s");
				}
				frames.push(frame);
				return { ok: true };
			};
			// The respawn must not launch a real Node rack here: install a fresh fake generation so the replay path runs.
			probe.ensure = () => {
				rackState(rack).child = new FakeChild() as never;
				rackState(rack).dead = false;
			};

			const released = await pool.releaseMemberDir("w1", wtOld);
			await flush();

			expect(released?.confirmed, `a release-dir timeout must confirm the release: ${JSON.stringify(released)}`).toBe(true);
			expect(pool.memberDir("w1"), "the host registration must be cleared").toBeUndefined();
			expect(rack.dirOf("w1"), "the rack directory view must agree with the cleared host registration").toBe(dir);
			const spawnFrames = frames.filter((frame) => frame.type === "spawn" && frame.name === "w1");
			expect(spawnFrames.length, "the crash respawn must replay one spawn frame for the member").toBeGreaterThanOrEqual(1);
			for (const frame of spawnFrames) {
				expect(frame.cwd, "the respawned session must start in the main directory, not the released worktree").toBe(dir);
				expect(frame.worktreeLock, "the released worktree lock must not be replayed").toBeUndefined();
			}
			const otherFrames = frames.filter((frame) => frame.type === "spawn" && frame.name === "w2");
			expect(otherFrames.length, "the sibling member must still be replayed after the rack crash").toBe(1);
			expect(otherFrames[0]?.cwd, "the sibling member keeps its own directory registration").toBe(wtOther);
			expect(otherFrames[0]?.worktreeLock, "the sibling member keeps its own worktree lock").toBe(lockOther);
		} finally {
			rackState(rack).child = undefined;
			pool.shutdown();
			await pool.shutdownAndWait().catch(() => undefined);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
