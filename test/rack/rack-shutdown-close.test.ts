import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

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

it("rack shutdown frame drains a wedged stdout pipe before exiting and still replies", { timeout: 30_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-shutdown-flush-"));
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
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-shutdown-small-buffer-"));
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
