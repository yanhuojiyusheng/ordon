import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { MAX_PROTOCOL_FRAME_CHARS } from "../../src/rack/rack-protocol.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
/** Shared production cap (`src/rack/rack-protocol.ts`): the reader must refuse a single frame above this, with an explicit error. */
const CAP = MAX_PROTOCOL_FRAME_CHARS;

type RackChild = {
	frames: unknown[];
	fatal?: { error?: string };
	stdinEnded: boolean;
	pid?: number;
	exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	write(text: string): void;
	writeAndDrain(text: string): Promise<void>;
	stopReadingStdout(): void;
	close(): void;
};

/** Spawn the real rack entry from source and collect its stdout frames, so a refusal is observed as the host would see it. */
function spawnRack(tag: string, options: { readStdout?: boolean } = {}): { child: RackChild; dir: string; close(): void; stderr(): string } {
	const dir = mkdtempSync(join(tmpdir(), `ordon-rack-cap-${tag}-`));
	let stderr = "";
	const proc = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "src/rack/rack.ts")], {
		cwd: dir,
		stdio: ["pipe", "pipe", "pipe"],
	});
	proc.stderr.setEncoding("utf8");
	proc.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	const frames: unknown[] = [];
	let buf = "";
	proc.stdout.setEncoding("utf8");
	// `readStdout: false` is the unread-pipe probe: nothing drains stdout, so its 64 KiB buffer fills and every later write waits.
	if (options.readStdout !== false) proc.stdout.on("data", (chunk: string) => {
		buf += chunk;
		let idx = buf.indexOf("\n");
		while (idx >= 0) {
			const line = buf.slice(0, idx).trim();
			buf = buf.slice(idx + 1);
			if (line) {
				try {
					frames.push(JSON.parse(line));
				} catch {
					frames.push({ unparsed: line.slice(0, 200) });
				}
			}
			idx = buf.indexOf("\n");
		}
	});
	else proc.stdout.pause();
	const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		proc.once("exit", (code, signal) => resolve({ code, signal }));
	});
	const child: RackChild = {
		frames,
		stdinEnded: false,
		pid: proc.pid,
		exit,
		write: (text) => {
			if (child.stdinEnded) return;
			proc.stdin.write(text);
		},
		writeAndDrain: (text) =>
			new Promise<void>((resolve) => {
				if (child.stdinEnded || proc.stdin.destroyed || proc.stdin.writableEnded) {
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
			}),
		stopReadingStdout: () => {
			proc.stdout.removeAllListeners("data");
			proc.stdout.pause();
		},
		close: () => {
			if (!proc.killed && proc.exitCode === null) proc.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		},
	};
	// Read lazily: the collector pushes into the same array the assertions read.
	Object.defineProperty(child, "fatal", {
		configurable: true,
		get: () => frames.find((frame) => (frame as { type?: string }).type === "fatal") as { error?: string } | undefined,
	});
	proc.stdin.on("error", () => {
		child.stdinEnded = true;
	});
	return { child, dir, close: child.close, stderr: () => stderr };
}

/** Wait for a frame satisfying `predicate`, or for the child to exit, at most `timeoutMs`. */
async function untilFrame(child: RackChild, predicate: (frames: unknown[]) => boolean, timeoutMs = 30_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate(child.frames)) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return predicate(child.frames);
}

/**
 * One stdin chunk. The reader may only ever see one chunk past the cap before refusing, so this is the exact overshoot bound the
 * `refused after N chars` diagnostic must satisfy — a deterministic, repeatable stand-in for the resident-memory readings, which
 * jittered by megabytes between runs because module/JIT warm-up and shutdown work land in the same window as the flood.
 */
const CHUNK = 64 * 1024;

/** Warm the child up to a steady state first: a second module load or lazy buffer growth would otherwise be mistaken for frame growth. */
async function warm(child: RackChild, tag: string): Promise<void> {
	child.write(`${JSON.stringify({ id: `warm-${tag}`, type: "hello" })}\n`);
	expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === `warm-${tag}`)), "warm-up hello").toBe(true);
	child.write(`${JSON.stringify({ id: `warm-big-${tag}`, type: "hello", pad: "w".repeat(512 * 1024) })}\n`);
	expect(
		await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === `warm-big-${tag}`)),
		"a mid-size legal frame warms the reader before any measurement",
	).toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 50));
}

it("rack stdin cap: a normal hello frame still answers, so the cap never misfires on legitimate traffic", async () => {
	const { child, close } = spawnRack("hello");
	try {
		child.write(`${JSON.stringify({ id: "h1", type: "hello" })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "h1")), "hello must still reply").toBe(true);
		const reply = child.frames.find((f) => (f as { id?: string }).id === "h1") as { ok?: boolean; data?: { pid?: number } };
		expect(reply.ok === true && typeof reply.data?.pid === "number", `a normal frame keeps working: ${JSON.stringify(reply)}`).toBe(true);
	} finally {
		close();
	}
});

it("rack stdin cap: a frame just under the cap (a legitimately large JSON command) is still handled", async () => {
	const { child, close } = spawnRack("under-cap");
	try {
		const pad = "x".repeat(CAP - 200);
		child.write(`${JSON.stringify({ id: "big", type: "hello", pad })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "big")), "a frame below the cap must be parsed, not refused").toBe(true);
		expect(child.fatal, `no refusal below the cap: ${JSON.stringify(child.frames.slice(0, 2))}`).toBeUndefined();
	} finally {
		close();
	}
});

it("rack stdin cap: an over-cap no-newline frame is refused explicitly, bounded in memory, and the input direction closes", { timeout: 90_000 }, async () => {
	// Three rounds: the bound must hold on a repeated run, not just on one lucky measurement.
	const refusedAfter: number[] = [];
	for (const round of [1, 2, 3]) {
		const { child, close } = spawnRack(`no-newline-${round}`);
		try {
			await warm(child, String(round));
			for (let sent = 0; sent < CAP + 2 * CHUNK; sent += CHUNK) child.write("x".repeat(CHUNK));
			expect(
				await untilFrame(child, (frames) => frames.some((f) => (f as { type?: string }).type === "fatal")),
				`round ${round}: the refusal must be reported as a fatal frame: ${JSON.stringify(child.frames.slice(-2))}`,
			).toBe(true);
			const fatal = child.fatal as { error?: string } | undefined;
			expect(
				typeof fatal?.error === "string" && fatal.error.includes(String(CAP)) && fatal.error.includes("newline"),
				`round ${round}: the error names the cap and the cause: ${JSON.stringify(fatal)}`,
			).toBe(true);
			// The diagnostic carries how much of the frame had arrived: the reader must stop within one chunk of the cap, so the
			// 8 MiB flood is never absorbed (an unbounded reader would have no count at all and keep the frame to the end).
			const match = /refused after (\d+) chars/.exec(String(fatal?.error));
			expect(match, `round ${round}: the refusal reports the bounded intake: ${JSON.stringify(fatal)}`).not.toBeNull();
			const count = Number(match?.[1]);
			refusedAfter.push(count);
			expect(count, `round ${round}: the reader stops within one ${CHUNK}-char chunk of the cap (got ${count})`).toBeLessThanOrEqual(CAP + CHUNK);
			const exited = await Promise.race([child.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000))]);
			expect(exited, `round ${round}: the input direction closes and the process ends instead of hanging on the pipe`).toBeDefined();
			expect(exited!.code === 1, `round ${round}: a protocol overflow ends the rack non-zero: ${JSON.stringify(exited)}`).toBe(true);
		} finally {
			close();
		}
	}
	expect(refusedAfter.length, `bounded rounds measured: ${JSON.stringify(refusedAfter)}`).toBe(3);
});

it("rack stdin cap: an oversized single frame that does carry its newline is refused the same way", async () => {
	const { child, close } = spawnRack("oversized-line");
	try {
		child.write(`${JSON.stringify({ id: "h1", type: "hello" })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "h1")), "hello before the flood").toBe(true);
		child.write(`${"y".repeat(CAP + 1)}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { type?: string }).type === "fatal")), "an over-cap line is refused even with its newline").toBe(true);
		const fatal = child.fatal as { error?: string } | undefined;
		expect(typeof fatal?.error === "string" && fatal.error.includes("exceeds"), `explicit refusal: ${JSON.stringify(fatal)}`).toBe(true);
		const exited = await Promise.race([child.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000))]);
		expect(exited?.code === 1, `non-zero exit after the refusal: ${JSON.stringify(exited)}`).toBe(true);
	} finally {
		close();
	}
});

it("rack stdin cap: an overflow with an output pipe nobody reads still exits at the deadline", { timeout: 60_000 }, async () => {
	const { child, close } = spawnRack("unread-stdout");
	try {
		// Prove the child process finished booting before plugging stdout; a blind sleep races module startup under heavy CI/parallel load.
		child.write(`${JSON.stringify({ id: "boot", type: "hello" })}\n`);
		expect(
			await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "boot")),
			"child rack must finish startup before filling the unread stdout pipe",
		).toBe(true);

		// Stop draining stdout completely, then send >1 MiB of hello replies (far exceeding the 64 KiB Linux pipe + Node stream buffers)
		// and wait for stdin backpressure to drain so the child has definitely processed enough hellos to wedge `process.stdout`.
		child.stopReadingStdout();
		const idPad = "0".repeat(200);
		for (let batch = 0; batch < 40; batch += 1) {
			let payload = "";
			for (let i = 0; i < 100; i += 1) {
				payload += `${JSON.stringify({ id: `f-${batch}-${i}-${idPad}`, type: "hello" })}\n`;
			}
			await child.writeAndDrain(payload);
		}
		await new Promise((resolve) => setTimeout(resolve, 200));

		const started = Date.now();
		for (let sent = 0; sent < CAP + 2 * CHUNK; sent += CHUNK) child.write("x".repeat(CHUNK));
		const exited = await Promise.race([child.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 20_000))]);
		expect(exited, "the bounded shutdown must end the process even when the fatal frame can never flush").toBeDefined();
		expect(exited!.code, `a protocol overflow ends the rack non-zero: ${JSON.stringify(exited)}`).toBe(1);
		const elapsed = Date.now() - started;
		// Its own deadline, not some later accident: it must outlast the short input path but stay inside the 5 s bound plus slack.
		expect(elapsed, `exit came from the bounded deadline, not from an unbounded wait (elapsed ${elapsed} ms)`).toBeGreaterThan(3_000);
		expect(elapsed, `the deadline still ends the process promptly (elapsed ${elapsed} ms)`).toBeLessThan(20_000);
	} finally {
		close();
	}
});

/** A legal hello frame whose serialized length reaches `chars` (the pad grows until the frame is at least that long). */
const legalFrame = (id: string, chars: number): string => {
	let pad = "";
	for (;;) {
		const frame = JSON.stringify({ id, type: "hello", pad });
		if (frame.length >= chars) return frame;
		pad += "x".repeat(Math.max(1, chars - frame.length));
	}
};

it("rack stdin cap: a near-cap legal frame followed by another legal frame in the same chunk is handled, not refused", async () => {
	const { child, close } = spawnRack("aggregate-ok");
	try {
		// Wait for the child rack to finish cold startup before measuring the 8 MB burst under parallel load.
		child.write(`${JSON.stringify({ id: "warmup", type: "hello" })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "warmup")), "rack child must answer warmup hello").toBe(true);
		// One write, two frames: their bytes sum past the cap, but each frame is under it. Summing the chunk used to refuse valid traffic.
		const first = legalFrame("near-cap", CAP - 5_000);
		const second = legalFrame("behind-it", 30_000);
		child.write(`${first}\n${second}\n`);
		expect(
			await untilFrame(child, (frames) =>
				frames.some((f) => (f as { id?: string }).id === "near-cap") && frames.some((f) => (f as { id?: string }).id === "behind-it"),
			),
			`both legal frames must be answered: ${JSON.stringify(child.frames.map((f) => (f as { id?: string }).id))}`,
		).toBe(true);
		expect(child.fatal, `aggregation must not be mistaken for an oversized frame: ${JSON.stringify(child.fatal)}`).toBeUndefined();
		// The direction is still alive afterwards, so the refusal never started.
		child.write(`${JSON.stringify({ id: "after", type: "hello" })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "after")), "the reader keeps serving").toBe(true);
	} finally {
		close();
	}
});

it("rack stdin cap: many legal frames written at once are all handled", async () => {
	const { child, close } = spawnRack("many-frames");
	try {
		child.write(`${JSON.stringify({ id: "warmup", type: "hello" })}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "warmup")), "rack child must answer warmup hello").toBe(true);
		const count = 500;
		let text = "";
		for (let i = 0; i < count; i += 1) text += `${JSON.stringify({ id: `m${i}`, type: "hello" })}\n`;
		child.write(text);
		expect(
			await untilFrame(child, (frames) => frames.filter((f) => (f as { id?: string }).id?.startsWith("m")).length >= count),
			`all ${count} frames must be answered: ${JSON.stringify(child.frames.filter((f) => (f as { id?: string }).id?.startsWith("m")).length)}`,
		).toBe(true);
		expect(child.fatal, `no refusal for legal traffic: ${JSON.stringify(child.fatal)}`).toBeUndefined();
	} finally {
		close();
	}
});

it("rack stdin cap: an over-cap frame in a chunk that also carries a legal frame still refuses, counting the offending frame only", async () => {
	const { child, close } = spawnRack("aggregate-over");
	try {
		// The negative control for the aggregation fix: per-frame accounting must still refuse, and the diagnostic must count the
		// offending frame rather than the whole chunk — otherwise the fix would have merely moved the false positive.
		const over = legalFrame("over-cap", CAP + 10);
		const behind = legalFrame("must-not-run", 20_000);
		const chunkChars = over.length + 1 + behind.length + 1;
		child.write(`${over}\n${behind}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { type?: string }).type === "fatal")), "an over-cap frame is still refused").toBe(true);
		const fatal = child.fatal as { error?: string } | undefined;
		expect(typeof fatal?.error === "string" && fatal.error.includes("exceeds"), `explicit refusal: ${JSON.stringify(fatal)}`).toBe(true);
		const count = Number(/refused after (\d+) chars/.exec(String(fatal?.error))?.[1]);
		expect(count, `the count is the offending frame (${over.length}), not the chunk (${chunkChars})`).toBeLessThan(chunkChars - 20_000);
		const exited = await Promise.race([child.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000))]);
		expect(exited?.code, `non-zero exit after the refusal: ${JSON.stringify(exited)}`).toBe(1);
	} finally {
		close();
	}
});

/** A short legal command padded with trailing spaces to exactly `rawChars` bytes: white space counts, the JSON does not grow. */
const paddedFrame = (id: string, rawChars: number): string => {
	const json = JSON.stringify({ id, type: "hello" });
	return json + " ".repeat(rawChars - json.length);
};

it("rack stdin cap: exactly the cap is accepted, CAP+1 and whitespace-padded over-cap frames are refused on their raw length", async () => {
	const { child, close } = spawnRack("raw-boundary");
	try {
		// Boundary: a frame of exactly CAP raw chars is legal and must be parsed (trimmed to its JSON first).
		child.write(`${paddedFrame("exact-cap", CAP)}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { id?: string }).id === "exact-cap")), "a frame at exactly the cap is answered").toBe(true);
		expect(child.fatal, `no refusal at the boundary: ${JSON.stringify(child.fatal)}`).toBeUndefined();
	} finally {
		close();
	}
});

it("rack stdin cap: a whitespace-padded frame one char over the cap is refused, counting raw bytes not the trimmed command", async () => {
	const { child, close } = spawnRack("raw-over");
	try {
		const overCap = paddedFrame("trimmed-is-tiny", CAP + 1);
		child.write(`${overCap}\n`);
		expect(await untilFrame(child, (frames) => frames.some((f) => (f as { type?: string }).type === "fatal")), "padding a short command past the cap is still over the cap").toBe(true);
		const fatal = child.fatal as { error?: string } | undefined;
		expect(typeof fatal?.error === "string" && fatal.error.includes("exceeds"), `explicit refusal: ${JSON.stringify(fatal)}`).toBe(true);
		// The count is the raw frame length: trimming to the small JSON must not make the frame look legal.
		const count = Number(/refused after (\d+) chars/.exec(String(fatal?.error))?.[1]);
		expect(count, `the refusal counts the raw frame (${CAP + 1}), not the trimmed command (${overCap.trim().length})`).toBeGreaterThan(CAP);
		const exited = await Promise.race([child.exit, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000))]);
		expect(exited?.code, `non-zero exit after the refusal: ${JSON.stringify(exited)}`).toBe(1);
	} finally {
		close();
	}
});
