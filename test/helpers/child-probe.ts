/**
 * 跨进程探针启动器：Node 原生 strip-types 直跑最新 `.ts` 源码，零编译。
 *
 * 跨进程锁、日志轮转、信号竞态这些用例必须真的拉起独立进程；`ts-loader.mjs` 只把
 * `src/` 内的 `.js` 相对导入映射到 `.ts`，因此探针里可以直接 import 源码。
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
	/** 等探针退出并拿到结果；超时先 SIGKILL 再以错误 reject，避免挂死整轮。 */
	done: Promise<ProbeResult>;
}

/** 启动一个 `.ts` 探针进程；子进程登记到 fixture 的 afterEach 回收。 */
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
			fail(new Error(`探针超时（> ${timeoutMs}ms）：${script}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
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
