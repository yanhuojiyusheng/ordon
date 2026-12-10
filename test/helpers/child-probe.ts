/**
 * Cross-process probe launcher: Node's built-in strip-types runs the latest `.ts` sources directly,
 * with zero compilation.
 *
 * Cases like cross-process locks, log rotation and signal races must really spawn an independent
 * process; `ts-loader.mjs` only maps relative `.js` imports inside `src/` to `.ts`, so probes can
 * import the sources directly.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trackChild } from "./fixture.ts";

const loaderPath = fileURLToPath(new URL("./ts-loader.mjs", import.meta.url));
const DEFAULT_TIMEOUT_MS = 30_000;

export interface ProbeResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

export interface ProbeOptions {
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface Probe {
	child: ChildProcess;
	stdout(): string;
	stderr(): string;
	/** Wait for the probe to exit and collect its result; on timeout SIGKILL it and reject instead, so the run cannot hang. */
	done: Promise<ProbeResult>;
}

/** Start a `.ts` probe process; the child is registered for teardown in the fixture's afterEach. */
export function spawnProbe(script: string, options: ProbeOptions = {}): Probe {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--import", loaderPath, script, ...(options.args ?? [])], {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	trackChild(child);
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const done = new Promise<ProbeResult>((settle, fail) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			fail(new Error(`probe timed out (> ${timeoutMs}ms): ${script}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
		}, timeoutMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			fail(error);
		});
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			settle({ code, signal, stdout, stderr });
		});
	});
	return { child, stdout: () => stdout, stderr: () => stderr, done };
}
