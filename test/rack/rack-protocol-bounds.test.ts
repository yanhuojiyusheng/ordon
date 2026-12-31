import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as hostModule from "../../src/rack/host.ts";
import { MAX_PROTOCOL_FRAME_CHARS as SHARED_MAX_PROTOCOL_FRAME_CHARS } from "../../src/rack/rack-protocol.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { rackState } from "./_rack-internals.ts";

// The protocol is newline-delimited JSON with one frame per line and, until this case existed, no bound at all: one peer that emits a
// very long line (a broken extension printing to stdout, or an enormous tool result) grew the host's `buffer` until the process died.
// Truncating such a line is not an option either: the rest of its bytes would be glued onto the next frame and every later message
// would be misparsed. So both sides cap one frame, reject the frame as a protocol violation with a diagnosable error, and close the
// connection. Legitimate large traffic (a 512KB tool result, several long lines) must stay intact.
const {
	RackProcess,
	MAX_PROTOCOL_FRAME_CHARS,
	MAX_STDIN_BACKLOG_FRAMES,
	MAX_STDIN_BACKLOG_CHARS,
} = hostModule;
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `predicate()` holds, at most `timeoutMs`. */
async function until(
	predicate: () => boolean,
	timeoutMs: number,
	stepMs = 20,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/** Each case gets its own crash log, so the assertions see only this case's entries. */
function crashScope() {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rack-bounds-"));
	trackTempDir(dir);
	const file = join(dir, "crash.log");
	const saved = process.env.PI_ORDON_CRASH_LOG;
	process.env.PI_ORDON_CRASH_LOG = file;
	return {
		file,
		text: (): string => {
			process.env.PI_ORDON_CRASH_LOG = file;
			return readFileText(file);
		},
		entries: (source: string): string[] => {
			process.env.PI_ORDON_CRASH_LOG = file;
			const text = readFileText(file);
			return text
				.split("\n")
				.filter(
					(line) => line.startsWith("=====") && line.includes(`[${source}]`),
				);
		},
		restore: () => {
			if (saved === undefined) delete process.env.PI_ORDON_CRASH_LOG;
			else process.env.PI_ORDON_CRASH_LOG = saved;
		},
	};
}

/** Read a crash log that may not exist yet (`appendCrashLog` creates it on the first entry). */
function readFileText(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

/** A fake child whose stdin reports whatever the case needs; `once`/`off` exist only where backpressure is exercised. */
type FakeStdin = {
	write(
		chunk: string,
		callback?: (error?: Error | null) => void,
	): boolean | undefined;
	once?(event: string, listener: () => void): void;
	off?(event: string, listener: () => void): void;
};

const fakeChild = (stdin: FakeStdin, killed: string[] = []) => ({
	exitCode: null,
	signalCode: null,
	kill: (signal?: NodeJS.Signals): boolean => {
		killed.push(signal ?? "default");
		return true;
	},
	stdin,
});

it("rack-protocol-bounds: an over-limit inbound frame is rejected as a protocol violation, fails the in-flight RPCs naming the limit and closes the connection", async () => {
	const scope = crashScope();
	const dir = trackTempDir(
		mkdtempSync(join(tmpdir(), "ordon-rack-overflow-host-")),
	);
	const rack = new RackProcess("rack-overflow", dir);
	const killed: string[] = [];
	const frames: string[] = [];
	rackState(rack).child = fakeChild(
		{
			write(chunk: string) {
				frames.push(chunk);
				return true;
			},
		},
		killed,
	);
	try {
		const inFlight = rack.send({ type: "hello" }, 60_000);
		expect(
			frames.length,
			"the request frame itself must be written normally",
		).toBe(1);
		expect(
			rackState(rack).pending.size,
			"the request must be in flight before the violation",
		).toBe(1);

		// One never-terminated line past the cap: the buffer would otherwise grow without any limit.
		const startedAt = performance.now();
		rackState(rack).ingest("x".repeat(MAX_PROTOCOL_FRAME_CHARS + 1));
		const elapsedMs = performance.now() - startedAt;

		const rejected = await inFlight.then(
			() => null,
			(error) => error,
		);
		expect(
			rejected,
			"an over-limit frame must reject the in-flight RPC instead of leaving it to the timeout",
		).toBeInstanceOf(Error);
		expect(
			rejected?.message,
			`the rejection must name the cap: ${rejected?.message}`,
		).toContain(String(MAX_PROTOCOL_FRAME_CHARS));
		expect(
			rejected?.message,
			`the rejection must say it was a rejected frame, not a timeout: ${rejected?.message}`,
		).toContain("frame");
		expect(
			elapsedMs,
			`detecting the overflow must stay cheap (${Math.round(elapsedMs)}ms)`,
		).toBeLessThan(2_000);

		expect(
			rackState(rack).pending.size,
			`nothing may stay pending after the violation: ${rackState(rack).pending.size}`,
		).toBe(0);
		expect(
			rackState(rack).buffer,
			"the oversized line must be dropped, never truncated and glued onto the next frame",
		).toBe("");
		expect(
			killed.length,
			"the connection must be closed (the process group is killed), not silently kept",
		).toBeGreaterThan(0);
		expect(
			scope.entries("rack-protocol-overflow").length,
			"the violation must be recorded once in the crash log",
		).toBe(1);
		const log = scope.text();
		expect(
			log,
			`the crash log must name the limit and the observed size: ${log.slice(0, 400)}`,
		).toContain(`${MAX_PROTOCOL_FRAME_CHARS}-char limit`);
		expect(
			log,
			"the retained detail must be bounded: it may not contain the whole multi-megabyte frame",
		).not.toContain("x".repeat(401));
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		scope.restore();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: a 512KB single frame and several long lines still arrive intact (the cap never rejects legitimate traffic)", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-large-")));
	const rack = new RackProcess("rack-large", dir);
	const ids: string[] = [];
	rackState(rack).child = fakeChild({
		write(chunk: string) {
			ids.push(JSON.parse(chunk).id as string);
			return true;
		},
	});
	try {
		const big = "y".repeat(512 * 1024);
		const first = rack.send({ type: "hello", padding: big }, 60_000);
		const second = rack.send({ type: "hello", padding: big }, 60_000);
		expect(ids.length, "both 512KB request frames must be written").toBe(2);

		const reply = (id: string, pid: number) =>
			JSON.stringify({ id, type: "reply", ok: true, data: { pid, text: big } });
		const firstLine = reply(ids[0]!, 1);
		const secondLine = reply(ids[1]!, 2);
		// A long line arrives over many pipe reads: feed it as a fragment first, then the rest plus a second whole long line.
		rackState(rack).ingest(firstLine.slice(0, 4_096));
		rackState(rack).ingest(`${firstLine.slice(4_096)}\n${secondLine}\n`);
		expect(
			(await first).pid,
			"a 512KB reply split across chunks must still resolve",
		).toBe(1);
		expect(
			(await second).text,
			"every later long line in the same chunk must still resolve",
		).toBe(big);
		expect(rackState(rack).buffer, "no complete line may be left behind").toBe(
			"",
		);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: while the child's stdin is full later frames wait for drain instead of queueing, and a closed pipe releases the gate at once", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-drain-")));
	const rack = new RackProcess("rack-drain", dir);
	const written: string[] = [];
	const listeners = new Map<string, Set<() => void>>();
	const emit = (event: string): void => {
		for (const listener of listeners.get(event) ?? []) listener();
	};
	let full = true;
	const stdin: FakeStdin = {
		write(chunk: string) {
			written.push(chunk);
			return !full;
		},
		once(event: string, listener: () => void) {
			const set = listeners.get(event) ?? new Set<() => void>();
			set.add(listener);
			listeners.set(event, set);
		},
		off(event: string, listener: () => void) {
			listeners.get(event)?.delete(listener);
		},
	};
	rackState(rack).child = fakeChild(stdin);
	try {
		const first = rack.send({ type: "hello" }, 60_000);
		const second = rack.send({ type: "hello" }, 60_000);
		expect(
			written.length,
			"the first frame goes out and reports a full pipe",
		).toBe(1);
		expect(
			rackState(rack).pending.size,
			"both RPCs register even while one frame waits",
		).toBe(2);
		await sleep(10);
		expect(
			written.length,
			"the second frame must wait for drain instead of queueing in memory",
		).toBe(1);
		full = false;
		emit("drain");
		expect(
			await until(() => written.length === 2, 1_000),
			"drain releases the queued frame",
		).toBe(true);

		const ids = [...rackState(rack).pending.keys()];
		rackState(rack).handleLine(
			JSON.stringify({ id: ids[0], type: "reply", ok: true, data: { pid: 1 } }),
		);
		rackState(rack).handleLine(
			JSON.stringify({ id: ids[1], type: "reply", ok: true, data: { pid: 2 } }),
		);
		expect((await first).pid).toBe(1);
		expect((await second).pid).toBe(2);
		expect(
			JSON.parse(written[1]!).id,
			"frames keep their arrival order through the gate",
		).toBe(ids[1]);

		// A dead pipe must release the gate too: otherwise a queued frame would park until the 60s RPC timeout while the write can never flush.
		stdin.write = (chunk: string) => {
			written.push(chunk);
			return false;
		};
		const waiter = rack.send({ type: "hello" }, 60_000);
		stdin.write = () => {
			throw new Error("EPIPE (closed)");
		};
		const closed = rack.send({ type: "hello" }, 60_000);
		await sleep(10);
		expect(
			written.length,
			"the queued frame must not be written while the gate is armed",
		).toBe(3);
		emit("close");
		const rejected = await closed.then(
			() => null,
			(error) => error,
		);
		expect(
			rejected?.message,
			"a closed pipe must fail the waiting frame at once",
		).toBe("EPIPE (closed)");
		const waiterId = [...rackState(rack).pending.keys()][0];
		rackState(rack).handleLine(
			JSON.stringify({
				id: waiterId,
				type: "reply",
				ok: true,
				data: { pid: 3 },
			}),
		);
		expect(
			(await waiter).pid,
			"the already-written frame still settles normally",
		).toBe(3);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: a frame whose RPC timed out while waiting for drain is cancelled and never reaches the child, and the waiting queue is bounded", async () => {
	const dir = trackTempDir(
		mkdtempSync(join(tmpdir(), "ordon-rack-drain-timeout-")),
	);
	const rack = new RackProcess("rack-drain-timeout", dir);
	const written: string[] = [];
	const listeners = new Map<string, Set<() => void>>();
	const emit = (event: string): void => {
		for (const listener of listeners.get(event) ?? []) listener();
	};
	let full = true;
	const stdin: FakeStdin = {
		write(chunk: string) {
			written.push(chunk);
			return !full;
		},
		once(event: string, listener: () => void) {
			const set = listeners.get(event) ?? new Set<() => void>();
			set.add(listener);
			listeners.set(event, set);
		},
		off(event: string, listener: () => void) {
			listeners.get(event)?.delete(listener);
		},
	};
	rackState(rack).child = fakeChild(stdin);
	try {
		const first = rack.send({ type: "hello", padding: "first-frame" }, 60_000);
		// Queued behind the full pipe, then abandoned by its own timeout before any drain: the child must never see this frame, or it would
		// run a prompt whose caller already received a timeout (a ghost task).
		const orphan = rack
			.send({ type: "hello", padding: "orphan-frame" }, 80)
			.then(
				() => null,
				(error: Error) => error,
			);
		expect(written.length, "only the first frame is written").toBe(1);
		expect(
			rackState(rack).stdinBacklog.length,
			"the second frame waits for drain",
		).toBe(1);
		const timedOut = await orphan;
		expect(
			timedOut?.message,
			`the queued frame must time out as usual: ${timedOut?.message}`,
		).toContain("timeout on");
		expect(
			rackState(rack).stdinBacklog.length,
			"the timeout cancels the queued frame synchronously (no bytes stay pinned)",
		).toBe(0);

		// The gate does open later, and it must skip the abandoned frame while still writing what is live.
		full = false;
		emit("drain");
		await sleep(20);
		expect(written.length, "drain must write only live frames").toBe(1);
		expect(
			written.some((chunk) => chunk.includes("orphan-frame")),
			"the child must never receive the abandoned frame",
		).toBe(false);

		const firstId = [...rackState(rack).pending.keys()][0];
		rackState(rack).handleLine(
			JSON.stringify({
				id: firstId,
				type: "reply",
				ok: true,
				data: { pid: 1 },
			}),
		);
		expect((await first).pid, "the written frame still settles").toBe(1);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: the waiting queue stops at its depth bound and refuses the frames past it with an explicit backpressure error", async () => {
	const dir = trackTempDir(
		mkdtempSync(join(tmpdir(), "ordon-rack-backlog-")),
	);
	const rack = new RackProcess("rack-backlog", dir);
	const written: string[] = [];
	const listeners = new Map<string, Set<() => void>>();
	const emit = (event: string): void => {
		for (const listener of listeners.get(event) ?? []) listener();
	};
	let full = true;
	const stdin: FakeStdin = {
		write(chunk: string) {
			written.push(chunk);
			return !full;
		},
		once(event: string, listener: () => void) {
			const set = listeners.get(event) ?? new Set<() => void>();
			set.add(listener);
			listeners.set(event, set);
		},
		off(event: string, listener: () => void) {
			listeners.get(event)?.delete(listener);
		},
	};
	rackState(rack).child = fakeChild(stdin);
	try {
		// One frame goes out (the pipe reports full), the queue takes exactly its depth, and the frames past it are refused instead of
		// being kept as closures holding their whole payload (the unbounded backlog this case pins).
		const live: Promise<Record<string, unknown>>[] = [];
		const refusals: Promise<unknown>[] = [];
		for (let index = 0; index < MAX_STDIN_BACKLOG_FRAMES + 3; index++) {
			const sent = rack.send(
				{ type: "hello", padding: `frame-${index}` },
				60_000,
			);
			if (index <= MAX_STDIN_BACKLOG_FRAMES) live.push(sent);
			else
				refusals.push(
					sent.then(
						() => null,
						(error: Error) => error,
					),
				);
		}
		expect(written.length, "the first frame is written at once").toBe(1);
		expect(
			rackState(rack).stdinBacklog.length,
			"the queue stops at its depth bound",
		).toBe(MAX_STDIN_BACKLOG_FRAMES);
		const refused = await Promise.all(refusals);
		for (const error of refused) {
			expect(error, "the frame past the bound must be refused").toBeInstanceOf(
				Error,
			);
			expect(
				(error as Error).message,
				`the refusal must name the backpressure limits: ${(error as Error).message}`,
			).toContain("stdin is still full");
		}
		const queuedChars = rackState(rack).stdinBacklog.reduce(
			(total, item) => total + item.line.length,
			0,
		);
		expect(
			queuedChars,
			"the queue also stays under its byte bound",
		).toBeLessThanOrEqual(MAX_STDIN_BACKLOG_CHARS);

		full = false;
		emit("drain");
		expect(
			await until(() => written.length === MAX_STDIN_BACKLOG_FRAMES + 1, 2_000),
			"drain flushes every accepted frame",
		).toBe(true);
		const order = written.map((chunk) =>
			Number((chunk.match(/frame-(\d+)/) ?? [])[1]),
		);
		expect(
			order,
			`frames keep their arrival order through the gate: ${order.join(",")}`,
		).toEqual(
			Array.from({ length: MAX_STDIN_BACKLOG_FRAMES + 1 }, (_, index) => index),
		);

		const ids = [...rackState(rack).pending.keys()];
		for (const id of ids) {
			rackState(rack).handleLine(
				JSON.stringify({ id, type: "reply", ok: true, data: { pid: 1 } }),
			);
		}
		expect((await Promise.all(live)).length).toBe(MAX_STDIN_BACKLOG_FRAMES + 1);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: a member_rpc reply whose process generation was replaced is dropped and reported instead of reaching the new child", async () => {
	const scope = crashScope();
	const dir = trackTempDir(
		mkdtempSync(join(tmpdir(), "ordon-rack-stale-reply-")),
	);
	const rack = new RackProcess("rack-stale-reply", dir);
	// One frame list per generation: a reply that leaks across must show up in the wrong one.
	const oldFrames: string[] = [];
	const newFrames: string[] = [];
	rackState(rack).child = fakeChild({
		write(chunk: string) {
			oldFrames.push(chunk);
			return true;
		},
	});
	// Each member_rpc request parks on its own deferred reply, so the first one can resolve after the generation is gone.
	const waiting: ((reply: { ok: boolean; text: string }) => void)[] = [];
	rack.onMemberRpc(() => new Promise((resolve) => waiting.push(resolve)));
	try {
		const oldPending = rack.send({ type: "hello" }, 60_000);
		rackState(rack).handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-1",
				name: "dev",
				request: { kind: "note" },
			}),
		);
		expect(waiting.length, "the old generation's request is in flight").toBe(1);

		// Standard teardown, then a fresh generation: both the RPC and the request belong to the dead process.
		rackState(rack).failAll("rack rack-stale-reply exited (code=1)");
		const dead = await oldPending.then(
			() => null,
			(error: Error) => error,
		);
		expect(
			dead?.message,
			`the old generation's pending entry must fail explicitly: ${dead?.message}`,
		).toContain("exited (code=1)");
		rackState(rack).child = fakeChild({
			write(chunk: string) {
				newFrames.push(chunk);
				return true;
			},
		});

		// The slow handler resolves only now: its answer belongs to a process nobody can talk to anymore.
		waiting[0]?.({ ok: true, text: "late answer" });
		await sleep(20);
		expect(
			newFrames.length,
			"the replacement process must never receive the stale reply",
		).toBe(0);
		expect(
			oldFrames.some((chunk) => chunk.includes("member_rpc_reply")),
			"the dead generation must not receive it either",
		).toBe(false);
		expect(
			scope.entries("rack-stale-reply").length,
			"the dropped reply must be reported, not silent",
		).toBe(1);
		expect(
			scope.text(),
			"the report names the request whose answer was dropped",
		).toContain("mrpc-1");

		// The new generation works normally, including a request that reuses the very same rpcId: ownership is per request, not per id.
		const fresh = rack.send({ type: "hello" }, 60_000);
		rackState(rack).handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-1",
				name: "dev",
				request: { kind: "note" },
			}),
		);
		expect(
			waiting.length,
			"the new generation's request reaches the handler",
		).toBe(2);
		waiting[1]?.({ ok: true, text: "fresh answer" });
		expect(
			await until(
				() =>
					newFrames.some(
						(chunk) =>
							chunk.includes("member_rpc_reply") &&
							chunk.includes("fresh answer"),
					),
				1_000,
			),
			"the new generation's own reply is written to it",
		).toBe(true);
		const freshId = JSON.parse(newFrames[0]!).id as string;
		rackState(rack).handleLine(
			JSON.stringify({
				id: freshId,
				type: "reply",
				ok: true,
				data: { pid: 2 },
			}),
		);
		expect(
			(await fresh).pid,
			"the new generation's pending entry is untouched by the stale teardown",
		).toBe(2);
		const reply = JSON.parse(
			newFrames.find((chunk) => chunk.includes("member_rpc_reply"))!,
		) as { rpcId: string; text: string };
		expect(reply.rpcId).toBe("mrpc-1");
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		scope.restore();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-protocol-bounds: the rack side rejects an over-limit frame itself (diagnosable fatal, then a closed connection), and a 512KB frame still works end to end", async () => {
	const scope = crashScope();
	const dir = trackTempDir(
		mkdtempSync(join(tmpdir(), "ordon-rack-overflow-rack-")),
	);
	const rack = new RackProcess("rack-overflow-rack", dir);
	try {
		const hello = await rack.send({ type: "hello" }, 20_000);
		expect(
			hello.type,
			"the handshake must work before the violation",
		).toBeUndefined();

		// A legitimate large frame first: 512KB through the real pipe, answered normally.
		const big = "z".repeat(512 * 1024);
		const bigReply = await rack.send({ type: "hello", padding: big }, 20_000);
		expect(
			bigReply.type,
			"a 512KB frame must still be accepted by the rack",
		).toBeUndefined();

		const startedAt = performance.now();
		// Registered before the violation: a protocol violation ends the generation, so exactly one crash must be reported for it.
		const crashes: string[] = [];
		rack.onCrash((reason) => crashes.push(reason));
		const firstPid = rackState(rack).child?.pid;
		const rawStdin = rackState(rack).child?.stdin;
		expect(rawStdin, "the rack child must expose its stdin pipe").toBeDefined();
		// Write straight to the child's stdin: host dispatch pre-checks outbound frames now, so this exercises the rack-side guard itself.
		rawStdin!.write(
			`${JSON.stringify({ id: "raw-overflow", type: "hello", padding: "x".repeat(SHARED_MAX_PROTOCOL_FRAME_CHARS + 1_024) })}\n`,
		);
		// Wait budget stays above the 5s bounded-close deadline (src/rack/bounded-close.ts) so parallel load cannot make the
		// deadline fallback look like a missing crash report; the elapsed bound keeps matching headroom.
		expect(
			await until(() => crashes.length > 0, 15_000),
			"the rack's fatal frame must close the connection",
		).toBe(true);
		const elapsedMs = performance.now() - startedAt;
		expect(
			elapsedMs,
			`the end-to-end rejection must be quick (${Math.round(elapsedMs)}ms)`,
		).toBeLessThan(20_000);

		expect(
			scope.entries("rack-protocol-overflow").length,
			"the rack must log the violation once (no silent truncation)",
		).toBe(1);

		// The connection really closes: the generation is stopped and reported once with the violation reason (no bare SIGKILL crash, no second
		// `rack-exit` entry), and the foreground relaunches at the backoff, so the next RPC already runs on a fresh process.
		expect(crashes.length, "exactly one crash for this generation").toBe(1);
		expect(
			crashes[0],
			`the crash must carry the violation reason: ${crashes[0]}`,
		).toContain(String(SHARED_MAX_PROTOCOL_FRAME_CHARS));
		expect(
			crashes[0],
			`the crash must say the frame was refused: ${crashes[0]}`,
		).toContain("refusing");
		expect(
			scope.entries("rack-exit").length,
			"the intentional kill must not write a second exit log",
		).toBe(0);
		expect(
			await until(
				() =>
					rackState(rack).child !== undefined &&
					rackState(rack).child?.pid !== firstPid,
				10_000,
			),
			"the foreground must relaunch a fresh generation after the backoff",
		).toBe(true);
		const revived = await rack.send({ type: "hello" }, 20_000);
		expect(
			revived.type,
			"the relaunched generation must answer normally",
		).toBeUndefined();
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
		rmSync(dir, { recursive: true, force: true });
	}
});
