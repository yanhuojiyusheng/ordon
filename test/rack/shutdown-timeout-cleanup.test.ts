import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackProcess } from "../../src/rack/host.ts";
import type { FakeTimer } from "./_rack-internals.ts";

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
	const dir = mkdtempSync(join(tmpdir(), "steward-shutdown-timeout-"));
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
	const dir = mkdtempSync(join(tmpdir(), "steward-shutdown-normal-"));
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
