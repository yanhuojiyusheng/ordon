/**
 * worktree 巨域共享夹具：真 git 仓库、跨进程探针、env 覆写与回收。
 *
 * 全部跨进程剧本都在 `_worktree-probes/*.probe.ts`：由 `spawnProbe`（`--experimental-strip-types`
 * + `test/helpers/ts-loader.mjs`）直接跑最新 `src/` 源码，**不存在任何编译产物目录**，
 * 因此也彻底去掉了旧 runner 的 `STEWARD_UNIT_BUILD`。
 */

import { type ChildProcess, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StewardCommandDeps } from "../../src/extension/steward.ts";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam, ensureDirs } from "../../src/team/team.ts";
import { type RackPool, RackProcess } from "../../src/rack/host.ts";
import { DeliveryController } from "../../src/workflow/runtime-delivery.ts";
import { TaskController } from "../../src/workflow/runtime-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import * as wt from "../../src/workflow/worktree.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawnProbe, type Probe } from "../helpers/child-probe.ts";
import { trackChild, trackRuntime, trackTempDir } from "../helpers/fixture.ts";


export { freshProject, trackChild, trackRuntime, trackTempDir } from "../helpers/fixture.ts";
export { fixtureTeam, hireApproved } from "../helpers/team-factory.ts";

/** 无头等待的默认上界，与旧 `waitForChildFile` 默认值一致。 */
const DEFAULT_WAIT_MS = 12_000;
const STALL_REPORT_MS = 20;

/** 干净 git 仓库（`withGit=false` 时只落一个 README，用来造「非 git 仓库」现场）。 */
export function freshRepo(tag: string, withGit = true): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	writeFileSync(join(dir, "README.md"), "hello\n");
	if (withGit) {
		wt.git(dir, ["init", "-q", "-b", "main"]);
		wt.git(dir, ["config", "user.email", "t@example.com"]);
		wt.git(dir, ["config", "user.name", "t"]);
		wt.git(dir, ["config", "commit.gpgsign", "false"]);
		wt.git(dir, ["add", "-A"]);
		wt.git(dir, ["commit", "-q", "-m", "init"]);
	}
	return dir;
}

/**
 * 等子进程写出某个信号文件。
 *
 * 三件事必须同时做到，否则用例会挂死到全局超时、或者把失败读成「环境慢」：
 * 1. 子进程早退（退出码/信号）立刻报错，带上已缓存的 stderr 与还剩多少预算；
 * 2. 等不到文件时按 deadline 报错，绝不 `while (!existsSync(...))` 无界自旋；
 * 3. 报错能区分「子进程先死了」「启动慢没赶上」「写错路径」三类现场。
 */
export async function waitForChildFile(
	path: string,
	child: ChildProcess,
	options: { timeoutMs?: number; label?: string } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	let seenExit: string | null = null;
	const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
		seenExit = `${signal ? `signal=${signal}` : `code=${code}`}`;
	};
	child.once("exit", onExit);
	// stderr 只在这里收集，用于失败诊断。挂上 data 监听后流保持流动，
	// 子进程崩溃前写的最后一行才不会丢（否则诊断会变成空串）。
	const stderrChunks: string[] = [];
	const onStderr = (chunk: unknown) => {
		stderrChunks.push(String(chunk));
		if (stderrChunks.length > 32) stderrChunks.splice(0, stderrChunks.length - 32);
	};
	if (child.stderr) child.stderr.on("data", onStderr);
	try {
		while (!existsSync(path)) {
			if (seenExit !== null || child.exitCode !== null || child.signalCode !== null) {
				const why = seenExit ?? `code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}`;
				throw new Error(`子进程先退出了（${why}），没写出 ${label}：${describeChild(child, stderrChunks.join(""), path)}`);
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error(`等 ${label} 超时（${timeoutMs}ms）：${describeChild(child, stderrChunks.join(""), path)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, Math.min(STALL_REPORT_MS, left)));
		}
		return readFileSync(path, "utf8");
	} finally {
		child.off("exit", onExit);
		child.stderr?.off("data", onStderr);
	}
}

/** 等一个「没有归属子进程」的信号文件（前台 rack 交接、FIFO 之类由别的进程推进的场景）。 */
export async function waitForFile(path: string, options: { timeoutMs?: number; label?: string } = {}): Promise<string> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`等 ${label} 超时（${timeoutMs}ms，预期文件 ${path}）`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(STALL_REPORT_MS, left)));
	}
	return readFileSync(path, "utf8");
}

/** 子进程现场描述：活着就报 pid 与终止状态，死了带退出码、信号与 stderr 尾行。 */
function describeChild(child: ChildProcess, stderr: string, path: string): string {
	const text = stderr.trim();
	const tail = text ? `\n  子进程 stderr（尾 800 字）：${text.slice(-800)}` : "\n  子进程 stderr 为空";
	if (child.exitCode !== null || child.signalCode !== null) {
		return `已退出（code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}，预期文件 ${path}）${tail}`;
	}
	return `仍在运行（pid=${child.pid}，${child.killed ? "已收到终止信号" : "未收到终止信号"}，预期文件 ${path}）${tail}`;
}

/**
 * 用例内临时覆写环境变量：同步/异步回调都支持，结束（含抛错）必还原。
 *
 * 同步段一律走这里，别手写 save/restore：漏一处就会污染同文件后续用例（Vitest 同文件顺序执行）。
 */
export function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
	const restore = () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	let result: T;
	try {
		result = fn();
	} catch (error) {
		restore();
		throw error;
	}
	if (result instanceof Promise) {
		return result.finally(restore) as T;
	}
	restore();
	return result;
}

/** `mkfifo` 是否可用：没有它造不出「判读卡在 open 上」的暂停点。 */
export function hasMkfifo(): boolean {
	try {
		execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}


// ---------------------------------------------------------------------------
// 内部视图：用例要直接驱动不做成公开方法的内部路径
// ---------------------------------------------------------------------------

/**
 * runtime 内部句柄。worktree 巨域有一批用例必须按协调器口径驱动
 * （isolateFor / bind / settle / isBound、成员交付、任务控制器、主目录写者互斥），
 * 这些在 TS 里都是 private，集中在这里一次断言，13 个用例文件不再各写一份 `as unknown as`。
 */
export interface RuntimeInternals {
	worktrees: WorktreeCoordinator;
	delivery: DeliveryController;
	tasks: TaskController;
	mainWriterMember: string | undefined;
	/**
	 * `StewardRuntime.isolateFor` 是私有方法，但用例要直接验证「该不该隔离」这一层裁决，
	 * 这里按它在类里的真实签名（缺省 verdict 由 runtime 自己算）如实声明。
	 */
	isolateFor(
		taskId: string,
		target: string,
		verdict?: ReturnType<typeof wt.needsIsolation>,
		existing?: WorktreeRecord,
		assigner?: string,
	): ReturnType<WorktreeCoordinator["isolateFor"]>;
}

export const internals = (rt: StewardRuntime): RuntimeInternals => rt as unknown as RuntimeInternals;

/** rack 进程内部登记（`spawned` 成员集合、成员 → 目录）。 */
export interface RackInternals {
	spawned: Set<string>;
	dirs: Map<string, { cwd: string }>;
}

export const rackInternals = (rack: RackProcess): RackInternals => rack as unknown as RackInternals;

/** rack 池内部登记（成员 → 目录、成员 → rack）。 */
export interface PoolInternals {
	memberDirs: Map<string, { cwd: string }>;
	rackFor(member: string): RackProcess;
}

export const poolInternals = (pool: RackPool): PoolInternals => pool as unknown as PoolInternals;

// ---------------------------------------------------------------------------
// 探针剧本入口
// ---------------------------------------------------------------------------

const PROBE_DIR = fileURLToPath(new URL("./_worktree-probes/", import.meta.url));
const LOADER = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));

/** 探针文件的绝对路径。 */
export const probePath = (name: string): string => join(PROBE_DIR, name);

/** 给 git hook 之类「不能起 JS 进程」的现场拼一条带 loader 的 node 命令行。 */
export function stripTypesProbeCommand(name: string, args: string[]): string {
	return [process.execPath, "--experimental-strip-types", "--import", LOADER, probePath(name), ...args]
		.map((part) => `'${part.replaceAll("'", "'\\''")}'`)
		.join(" ");
}

/** 起一个探针，并把「超时 reject」兜住：用例只等 close 时不会留下未处理拒绝。 */
function startProbe(name: string, args: string[], env: Record<string, string> = {}, timeoutMs = 60_000): Probe {
	const probe = spawnProbe(probePath(name), { args, env, timeoutMs });
	probe.done.catch(() => {});
	return probe;
}

/** 建树子进程：`createWorktree` 结果写进 stdout（父进程按它断言，不靠退出码猜）。 */
export const spawnCreateWorktreeProbe = (root: string, taskId = "t-race"): Probe =>
	startProbe("create-worktree.probe.ts", [root], { PI_WT_TASK_ID: taskId });

/** 两个子进程站到起跑线再放闸的建树探针（`ready-<tag>` → `go` → `out-<tag>`）。 */
export const spawnGatedCreateWorktreeProbe = (root: string, tag: string): Probe =>
	startProbe("gated-create-worktree.probe.ts", [root, tag], { PI_WT_TASK_ID: "t-seize" });

/** prune 探针：结果 JSON 写进 outFile。 */
export const spawnPruneProbe = (root: string, outFile: string, env: Record<string, string> = {}): Probe =>
	startProbe("prune.probe.ts", [root, outFile], env);

/** 独占锁持有者：`acquireProjectLock(lock, "exclusive", 0)` → 写 signal → 等 ack → 释放。 */
export const spawnBusyLockProbe = (lock: string, signal: string, ack: string): Probe =>
	startProbe("busy-lock.probe.ts", [lock, signal, ack]);

interface DeptWorktreeResult {
	ok: boolean;
	created?: boolean;
	path?: string;
	message?: string;
}

export function spawnDeptWorktreeProbe(cwd: string, department = "研发部"): Probe {
	return startProbe("dept-worktree.probe.ts", [cwd, department]);
}

/** 跑一个探针并把它写在 stdout 的 JSON 解析出来（失败时带上真实 stderr）。 */
export async function probeJson<T>(probe: Probe): Promise<T> {
	const result = await probe.done;
	try {
		return JSON.parse(result.stdout.trim()) as T;
	} catch {
		throw new Error(`探针输出不是 JSON：${result.stdout}\n  探针 stderr：${result.stderr}`);
	}
}

/** 部门主分支懒建探针（单进程）：结果即 `ensureDepartmentWorktree` 的回执字段。 */
export const runDeptWorktreeProbe = async (cwd: string, department = "研发部"): Promise<DeptWorktreeResult> =>
	probeJson<DeptWorktreeResult>(spawnDeptWorktreeProbe(cwd, department));

/** 旧占位时间既超龄、又保证占位里的活 pid 确实是复用的（见源用例注释：整轮跑久后本进程不比占位新）。 */
export const staleClaimTime = (): number =>
	Math.min(Date.now() - 11 * 60_000, Date.now() - process.uptime() * 1000 - 120_000) / 1000;

/** 占位文件路径（`.<taskId>.claim` 同款后缀）。 */
export const claimPath = (root: string, taskId: string): string => `${wt.worktreePath(root, taskId)}.claim`;

/**
 * 两段测试暂停点（判完→夺权、搬完→还回）的硬上界。子进程等父进程 ack 最多等这么久，
 * 超时即失败——绝不允许无界等待；父进程侧另有自己的 `waitForChildFile` 预算。
 */
export const SEIZE_GATE_BUDGET_MS = 20_000;

/**
 * 造一个「已判陈旧、正停在夺权窗口里」的子进程现场。
 *
 * 父进程一律靠子进程写出的信号文件决定动手时机：固定 sleep 在宿主负载高、node 冷启慢时会错过窗口，
 * `bootDelayMs` 只改测试脚本自己的启动节奏（模拟冷启/负载），不影响被测算代码。
 * `mode: "crash"` 造「读模块前就炸」的现场（校验失败诊断里真带 stderr）。
 */
export function spawnSeizeChild(
	dir: string,
	options: { bootDelayMs?: number; claimDelayMs?: number; restoreDelayMs?: number; mode?: "create" | "crash"; taskId?: string; outFile: string },
): { child: ChildProcess; signalFile: string; ackFile: string; restoreSignalFile: string; restoreAckFile: string } {
	// 两段暂停点都是握手：子进程先写 signal 报「我已停在窗口里」，父进程摆好现场后写 ack 才继续。
	const signalFile = join(dir, "seize-signal");
	const ackFile = join(dir, "seize-ack");
	const restoreSignalFile = join(dir, "seize-restore-signal");
	const restoreAckFile = join(dir, "seize-restore-ack");
	const probe = startProbe(
		"seize-child.probe.ts",
		[dir, options.outFile],
		{
			PI_WT_TASK_ID: options.taskId ?? "t-seize",
			PI_WT_SEIZE_MODE: options.mode ?? "create",
			PI_WT_SEIZE_BOOT_DELAY_MS: String(options.bootDelayMs ?? 0),
			PI_STEWARD_TEST_CLAIM_DELAY_MS: String(options.claimDelayMs ?? SEIZE_GATE_BUDGET_MS),
			PI_STEWARD_TEST_CLAIM_RESTORE_DELAY_MS: String(options.restoreDelayMs ?? SEIZE_GATE_BUDGET_MS),
			PI_STEWARD_TEST_CLAIM_SIGNAL_FILE: signalFile,
			PI_STEWARD_TEST_CLAIM_ACK_FILE: ackFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_SIGNAL_FILE: restoreSignalFile,
			PI_STEWARD_TEST_CLAIM_RESTORE_ACK_FILE: restoreAckFile,
		},
		90_000,
	);
	return { child: probe.child, signalFile, ackFile, restoreSignalFile, restoreAckFile };
}

/** 父进程确认：窗口里要放的现场已经摆好，子进程可以继续了。 */
export const ackSeize = (path: string): void => {
	writeFileSync(path, "1");
};

/** 子进程侧公共尾巴：抢树的结果无论成败都写进 outFile，父进程按它断言而不是靠退出码猜。 */
export const seizeBody = (taskId: string): string => `createWorktree({ root: dir, taskId: ${JSON.stringify(taskId)} })`;

/**
 * 预算只有**一个**绝对截止时间（`deadlineAt`）：ready 与 rackReady 两段共享它，
 * 子进程的放行门也从它算剩余时间。各段各开一份预算，最坏能把一条用例拖成两倍。
 */
export const RACK_FIXTURE_BUDGET_MS = 45_000;
/**
 * 单条用例的看门狗必须比整段预算更长，否则预算耗尽时会先被看门狗截成「用例超时」，
 * 把「夹具启动慢」伪装成死循环，还丢掉带 pid/stderr 的精确诊断。
 */
export const RACK_FIXTURE_WATCHDOG_MS = RACK_FIXTURE_BUDGET_MS * 2;

/** 按 holder 的同一个绝对截止时间等信号文件：剩余预算由 `waitForChildFile` 自己结算。 */
export const waitForHolderFile = (holder: CheckoutHolder, path: string, label: string): Promise<string> =>
	waitForChildFile(path, holder.child, { timeoutMs: Math.max(0, holder.deadlineAt - Date.now()), label });

export interface CheckoutHolder {
	ready: string;
	rackReady: string;
	startRack: string;
	child: ChildProcess;
	exitCode: () => number | null;
	exited: Promise<void>;
	deadlineAt: number;
}

/**
 * 起一个前台子进程把 checkout 交给它的 rack：交接由 ready / rackReady / startRack 三个文件推进，
 * 句柄与清理都归调用方（各用例各造一次现场，互不影响）。
 * `budgetMs` 只供负控用例缩短（验证预算耗尽的诊断）；默认 `RACK_FIXTURE_BUDGET_MS`。
 */
export function spawnCheckoutHolder(dir: string, budgetMs = RACK_FIXTURE_BUDGET_MS): CheckoutHolder {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "w1", role: "worker", department: "研发部" }]);
	saveTeam(paths, team);
	const files = {
		ready: join(paths.root, "worktree-owner-ready"),
		rackReady: join(paths.root, "worktree-rack-ready"),
		startRack: join(paths.root, "worktree-start-rack"),
	};
	// 整段等待的同一个截止时间：子进程放行门与父进程两段等待都从它算剩余预算。
	const deadlineAt = Date.now() + budgetMs;
	const probe = startProbe(
		"checkout-holder.probe.ts",
		[dir, files.ready, files.rackReady, files.startRack],
		// 放行门用父进程算出的那个截止时间：预算换了（含负控缩短）子进程跟着换。
		{ PI_STEWARD_TEST_HOLDER_DEADLINE_AT: String(deadlineAt) },
		120_000,
	);
	// stderr 走 pipe 而不是 inherit：`waitForChildFile` 的失败诊断宣称带 stderr 尾行，
	// inherit 时诊断只会写「子进程 stderr 为空」；这里 pipe 下来再转发到本进程 stderr。
	probe.child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	const exited = new Promise<void>((resolve) => probe.child.once("exit", () => resolve()));
	return { ...files, child: probe.child, exitCode: () => probe.child.exitCode, exited, deadlineAt };
}

/** 部门主分支夹具：一份落盘的小花名册 + 一个把成员目录装卸打空的 runtime。 */
export interface DeptFixture {
	paths: StewardPaths;
	team: ReturnType<typeof loadTeam>;
	rt: StewardRuntime;
	tag: string;
}

export function deptFixture(dir: string, tag: string): DeptFixture {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
	]);
	team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	trackRuntime(rt);
	return { paths, team, rt, tag };
}



/**
 * 工具 `execute()` 的上下文入参：被测 execute 只读 `params`（`_id/signal/onUpdate/ctx` 都不参与），
 * 但 pi 的 `ToolDefinition.execute` 签名要求一份 `ExtensionToolContext`，用例里统一给这一份占位。
 */
export const TOOL_CTX = {} as unknown as ExtensionToolContext;

/**
 * 需要按 cwd 调工具的用例：被测 execute 只读 `ctx.cwd`，其余字段按 SDK 类型占位。
 */
export const toolCtx = (cwd: string): ExtensionToolContext => ({ cwd }) as unknown as ExtensionToolContext;

/**
 * 工具回执的纯文本：`ImageContent` 没有 `text`，与 `content` 缺失一样按空串拼接。
 */
export const contentText = (result: { readonly content?: ReadonlyArray<unknown> }): string =>
	(result.content ?? [])
		.map((part) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");

/**
 * 工具回执的 `details`：被测工具按分支返回多形状联合，用例只读取其中的判据字段。
 */
export const detailOf = (result: { readonly details?: unknown }): Record<string, unknown> =>
	(result.details ?? {}) as Record<string, unknown>;

/** 取 `{ ok }` 结构化结果的成功分支：失败分支按被测给出的 message 抛出。 */
export function okOf<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
	if (!result.ok) {
		const message = "message" in result && typeof result.message === "string" ? result.message : "";
		throw new Error(message || "结构化结果应成功");
	}
	return result as Extract<T, { ok: true }>;
}

/** 取必有记录：缺失即现场异常，直接抛出而不是静默 undefined。 */
export function recordOf<T>(record: T | undefined, label: string): T {
	if (record === undefined) throw new Error(`${label}：worktree 记录缺失`);
	return record;
}

/** 取拒绝结果的 reason：缺失即现场异常，直接抛出而不是静默空串。 */
export function reasonOf(result: { readonly reason?: string }, label: string): string {
	if (!result.reason) throw new Error(`${label}：拒绝结果缺 reason`);
	return result.reason;
}

/** 取 `{ isolation }` 结构化结果的隔离分支：未隔离时按被测给出的 reason 抛出。 */
export function isolateOf<T extends { isolation: boolean }>(result: T): Extract<T, { isolation: true }> {
	if (!result.isolation) {
		const reason = "reason" in result && typeof result.reason === "string" ? result.reason : "";
		throw new Error(reason || "结构化结果应隔离");
	}
	return result as Extract<T, { isolation: true }>;
}

/**
 * 手工放行的 promise：test 侧 lib 没有 `Promise.withResolvers`，且调用点常想「不带值放行」，
 * 这里把 `resolve` 的参数放成可选。
 */
export function withResolvers<T = void>(): { promise: Promise<T>; resolve: (value?: T) => void; reject: (reason?: unknown) => void } {
	const deferred: { promise: Promise<T>; resolve: (value?: T) => void; reject: (reason?: unknown) => void } = {
		promise: new Promise<T>(() => {}),
		resolve: () => {},
		reject: () => {},
	};
	deferred.promise = new Promise<T>((resolve, reject) => {
		deferred.resolve = (value?: T) => resolve(value as T);
		deferred.reject = reject;
	});
	return deferred;
}

/** 起一个本地 OpenAI 兼容 stub 模型服务，返回 baseUrl 与关闭器（真 rack 用例共用）。 */
export async function startStubModel(
	handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
	const server = createServer(async (request, response) => {
		await handler(request, response);
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error(`stub 服务没有拿到端口：${JSON.stringify(address)}`);
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}

/** 读 stub 请求体里最后一条消息的 role 与纯文本（模型据此决定回什么）。 */
export async function lastMessage(request: IncomingMessage): Promise<{ role?: string; text: string }> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
		messages?: Array<{ role?: string; content?: unknown }>;
	};
	const last = parsed.messages?.at(-1);
	const content = last?.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content
						.map((part) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
						.join("\n")
				: "";
	return { role: last?.role, text };
}

/** 一条 OpenAI 兼容的 SSE chunk。 */
export const sseFrame = (id: string, delta: Record<string, unknown>, finish: string | null): string =>
	`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: id, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** 把一段完整回复写回 stub 响应（首帧带 delta，尾帧带 finish_reason）。 */
export const sseReply = (response: ServerResponse, id: string, delta: Record<string, unknown>, finish: string): void => {
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.end(`${sseFrame(id, { role: "assistant", ...delta }, null)}${sseFrame(id, {}, finish)}data: [DONE]\n\n`);
};

/**
 * 组一条能真跑 `runStewardCommand` 的最小依赖：`notify` 文案收进 `notes`（用例断言提示用），
 * `confirm` 默认恒 true，`ui`/`reviewPendingHire` 给空实现（成员侧命令面用不到）。
 */
export function stewardCommandDeps(options: {
	dir: string;
	runtime: StewardRuntime;
	notes: string[];
	resetAll?: () => void;
	confirm?: () => Promise<boolean>;
}): StewardCommandDeps {
	const { dir, runtime, notes, resetAll = () => {}, confirm = async () => true } = options;
	return {
		runtime,
		ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string) => {
					notes.push(text);
				},
				confirm,
			},
		},
		resetAll,
		reviewPendingHire: async () => {},
	};
}

/** worktree 记录的基线提交：建树时必写，缺失即现场损坏，直接报出来而不是静默 undefined。 */
export function baseCommitOf(record: WorktreeRecord, label: string): string {
	if (!record.baseCommit) throw new Error(`${label}：worktree 记录缺 baseCommit（${record.taskId}）`);
	return record.baseCommit;
}

/** 主目录快照：非 git 仓或读失败时返回 undefined，用例里必须显式挡住而不是当空快照比。 */
export function snapshotOf(dir: string): wt.WorkingTreeSnapshot {
	const snapshot = wt.snapshotWorkingTree(dir);
	if (!snapshot) throw new Error(`应能对 ${dir} 取主目录快照`);
	return snapshot;
}

/** 部门主分支懒建的成功回执（判别联合收窄后）。 */
export type DeptEnsureOk = Extract<ReturnType<StewardRuntime["ensureDepartmentWorktree"]>, { ok: true }>;

/**
 * 断言部门主分支懒建成功并取出回执：失败时抛出带 message 的错误，
 * 既是类型收窄也是诊断（不靠 `!` 或断言写法把失败藏起来）。
 */
export function deptEnsured(
	rt: StewardRuntime,
	department = "研发部",
	options?: Parameters<StewardRuntime["ensureDepartmentWorktree"]>[1],
): DeptEnsureOk {
	const result = rt.ensureDepartmentWorktree(department, options);
	if (!result.ok) throw new Error(`懒建部门主分支应成功：${result.message}`);
	return result;
}

/** 隔离建树成功的回执（判别联合收窄后）。 */
export type IsolateOk = Extract<ReturnType<WorktreeCoordinator["isolateFor"]>, { isolation: true }>;

/** 断言隔离建树生效并取出回执，拒绝理由进诊断。 */
export function isolated(result: ReturnType<WorktreeCoordinator["isolateFor"]>): IsolateOk {
	if (!result.isolation) throw new Error(`任务应隔离建树：${result.reason}`);
	return result;
}

export const deptIndexFile = (paths: StewardPaths, taskId: string = wt.departmentWorktreeId("研发部")): string =>
	join(paths.root, "worktree-index", `${taskId}.json`);

/** 清掉一个临时目录（夹具已登记回收，这里只给用例内提前收现场用）。 */
export const dropDir = (dir: string): void => {
	rmSync(dir, { recursive: true, force: true });
};

/** 登记子进程供 afterEach 回收（用例自己接管句柄时用）。 */
export const trackProbeChild = (child: ChildProcess): ChildProcess => trackChild(child);
