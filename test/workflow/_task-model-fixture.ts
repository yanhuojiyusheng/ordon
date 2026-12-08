/**
 * task-model 域专属夹具：把旧 `scripts/unit/task-model.mjs` 里的本地原语收拢到一处。
 *
 * 只做本域需要的事，不外溢到 `test/helpers/**`（那四个文件是 Phase 0 的共享面，本域不改）。
 * 共享能力一律复用：`freshProject`/`trackTempDir`/`trackChild`（`helpers/fixture.ts`）、
 * `buildSampleTeam`/`hireApproved`（`helpers/team-factory.ts`）、`spawnProbe`（`helpers/child-probe.ts`）。
 */

import { execFileSync, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Member, MemberCost, MemberUsage, Role, Team } from "../../src/team/types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import type { StoredTask } from "../../src/workflow/task-journal.ts";
import type { RosterController } from "../../src/workflow/runtime-roster.ts";
import type { TaskStoreMutateOptions, TaskStoreMutation } from "../../src/workflow/task-store.ts";
import type {
	AssignedTaskRecord,
	DelegateEvent,
	MemberIdentity,
	QueuedTask,
	ReloadTask,
	ReportEvent,
	ReworkTaskResult,
} from "../../src/workflow/runtime-types.ts";
import type { WorktreeRecord, WorkingTreeSnapshot } from "../../src/workflow/worktree.ts";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { buildSampleTeam as buildSampleTeamRows, type SampleMemberInput } from "../helpers/team-factory.ts";

/** 仓库根：源码文本扫描（`:7385–7394` 那条）与 `src/rack/rack.ts` 直跑都以它为基准。 */
export const root = fileURLToPath(new URL("../..", import.meta.url));

/** 取工具回执里第一段文本：`content` 是 TextContent/ImageContent 联合，测试只关心文本。 */
export function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** 工具回执（旧 runner 只读 `isError` / `content` / `details` 三个字段）。 */
export interface ToolReceipt<D = Record<string, unknown>> {
	isError?: boolean;
	content: Array<{ type: string; text?: string }>;
	details?: D;
}

/**
 * 以工具真实的 5 参 `execute(id, params, signal, onUpdate, ctx)` 签名调用：
 * 旧 runner 只传前两参，这里统一补 `undefined` 与最小 `ctx`，避免每处手写样板。
 */
export async function callTool<D = Record<string, unknown>>(
	tool: unknown,
	id: string,
	params: Record<string, unknown>,
	options: { signal?: AbortSignal } = {},
): Promise<ToolReceipt<D>> {
	const execute = (
		tool as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: unknown,
			) => Promise<ToolReceipt<D>>;
		}
	).execute;
	return execute(id, params, options.signal, undefined, { cwd: root });
}

/** `tasks.json` 账本一行（旧 runner 直接 JSON.parse 后摸字段）。 */
export interface LedgerTask {
	taskId: string;
	text: string;
	state?: string;
	worktreeClaim?: { path?: string; createdAt?: number; ownerPid?: number; ownerInstanceId?: string };
	run?: { sessionId?: string };
	parentTaskId?: string;
	rootTaskId?: string;
}

/** 旧域的七人花名册（审查部/修复部/两名直属成员），本域 90 余处调用都靠它。 */
const SEED_MEMBERS: SampleMemberInput[] = [
	{ name: "m_rev", codename: "老陈", role: "manager", department: "审查部" },
	{ name: "r1", codename: "林清", role: "reviewer", department: "审查部" },
	{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
	{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
	{ name: "w2", codename: "阿青", role: "worker", department: "修复部" },
	{ name: "d1", codename: "知微", role: "planner", department: "" },
	{ name: "d2", codename: "苏明", role: "worker", department: "" },
];

/** 建目录 + 落七人花名册，返回本目录的 paths/team。 */
export function buildSampleTeam(dir: string): { paths: StewardPaths; team: Team } {
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	buildSampleTeamRows(
		team,
		paths,
		SEED_MEMBERS.map((member) => ({ ...member })),
	);
	saveTeam(paths, team);
	return { paths, team };
}

/**
 * 排空待办：搭乘单（`insert` 只投一条触发消息的并行工单）现在会续跑成独立回合，
 * 而 `settlePending` 只等调用那一刻在跑的回合，新排上的回合要再等一轮，所以循环到 pending 清空。
 */
export async function drainPending(runtime: TestRuntime, rounds = 6, timeoutMs = 3000): Promise<number> {
	const queued = runtime as unknown as { readonly pending: Map<string, unknown> };
	for (let i = 0; i < rounds && queued.pending.size > 0; i += 1) await runtime.settlePending(timeoutMs);
	return queued.pending.size;
}

/** 断言某次调用必须抛错，且报错文案命中给定正则（拒绝必须传到调用方，不能被 fire-and-forget 吞掉）。 */
export async function assertRejects(
	fn: () => Promise<unknown> | unknown,
	pattern: RegExp,
	message?: string,
): Promise<void> {
	let error: unknown;
	try {
		await fn();
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof Error)) throw new Error(message ?? `应抛出 ${pattern.toString()}，实际没有抛错（拒绝被吞掉了）`);
	if (!pattern.test(error.message)) {
		throw new Error(`报错文案不符，期望 ${pattern.toString()}，实际 ${JSON.stringify(error.message)}`);
	}
}

/** 建一个临时 git 仓库（已有一笔 init 提交），目录由 `trackTempDir` 兜底回收。 */
export function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	writeFileSync(join(dir, "README.md"), "init\n", "utf8");
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
	return dir;
}

/**
 * 判本机 Node 能不能直跑 `.ts`（`--experimental-strip-types` 擦除）。
 *
 * 返回 `undefined` 表示「没证据判成不支持」（照常跑断言），否则返回给用户看的跳过原因。
 * 构建字段缺失时退回一次最小子进程探针，且必须**两条同时成立**才算证据：探针非零退出 + Node
 * 自己的整行 `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`。
 * 只看 stderr 里有没有 `[ERR_NO_TYPESCRIPT]` 这个片段不行：成功子进程的启动提示、路径、或夹具
 * 自己的 `test harness: [ERR_NO_TYPESCRIPT] ignored` 都能把整条用例静默跳过（假绿）。
 */
export function typeScriptStripUnsupported(): string | undefined {
	const amaro = (process.config as { variables?: Record<string, unknown> }).variables?.["node_use_amaro"];
	if (amaro === true) return undefined;
	if (amaro === false) return "编译期未启用 TypeScript 擦除（node_use_amaro=false）";
	const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "-e", "const answer: number = 1;"], {
		encoding: "utf8",
		timeout: 15_000,
	});
	// status 为 null（被信号打断/超时）说明不是「缺擦除能力」，不拿它当跳过理由。
	if (probe.status === null || probe.status === 0) return undefined;
	// 认 Node 的**完整报错行**：发行版 v22.22.1 实测为
	// `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`。
	if (!/^Error \[ERR_NO_TYPESCRIPT\]: Node\.js is not compiled with TypeScript support$/m.test(probe.stderr ?? "")) return undefined;
	return `构建字段 node_use_amaro 缺失，且子进程以 exit=${probe.status} 报 Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support`;
}

/**
 * 测试替身面：旧 runner 直接摸运行时私有字段/内部控制器（本域 190+ 处），这里集中声明一次真实签名，
 * 让每条用例照常接受 `tsc` 检查。成员类型全部复用 `src/` 导出的公开类型，未放宽成 `unknown`/`any`。
 */
/**
 * 测试替身面（旧 runner 直接摸私有字段/内部控制器，本域 190+ 处）。`StewardRuntime` 带私有成员，
 * 逐字段声明比交叉类型稳：交叉会让同名私有成员互不相容。需要传给只收 `StewardRuntime` 的工厂时
 * 在调用处 `as unknown as StewardRuntime` 收窄。
 */
export interface TestRuntime extends Omit<StewardRuntime, never> {
	pending: Map<string, QueuedTask>;
	concurrentTasks: Set<string>;
	taskPromises: Map<string, Promise<void>>;
	taskQueues: Map<string, Promise<void>>;
	pausedTasks: ReloadTask[];
	/** 旧 runner 在运行时上手挂的「本轮 insert 记录」暂存位（并非 runtime 自身的成员）。 */
	inserts: Array<{ name: string; text: string }>;
	roster: RosterController;
	tasks: TestTaskController;
	delivery: TestDelivery;
	worktrees: TestWorktreeCoordinator;
	hasPausedTask(target: string, tasks?: readonly StoredTask[]): boolean;
	handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void>;
};

/** `TaskController` 的内部面：本域只碰这几个方法，签名照 `src/workflow/runtime-tasks.ts` 抄录。 */
export interface TestTaskController {
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T,
		options?: Omit<TaskStoreMutateOptions<T>, "closing">,
	): TaskStoreMutation<T>;
	queueTask(taskId: string, pending: QueuedTask, reportPath: string, options?: { requireExistingRow?: boolean }): Promise<void>;
	reworkTask(from: string, taskId: string, text: string, signal?: AbortSignal): Promise<ReworkTaskResult>;
	reloadAssignedTasks(force?: boolean): void;
	newPendingTask(target: string, text: string, assigner?: string, sender?: string, isolate?: boolean, files?: string[]): QueuedTask;
	settleTaskOutcome(input: SettleTaskOutcomeInput): void;
	settleDeliveredReport(input: SettleDeliveredReportInput): void;
	resolveTaskLineage(
		taskId: string,
		assignerId: string,
		isUserDirect: boolean,
		explicitParentId: string | undefined,
		tasks: ReadonlyMap<string, AssignedTaskRecord>,
	): { parentTaskId?: string; rootTaskId: string };
	releaseAbandonedPending(taskId: string, plan: ReworkPlanLike): void;
}

interface SettleDeliveredReportInput {
	taskId: string;
	pending: QueuedTask;
	reportPath: string;
	startedAt: number;
	cleanupWarning: string | undefined;
}

interface SettleTaskOutcomeInput extends SettleDeliveredReportInput {
	memberRole: Role;
	memberDepartment: string;
	memberModel: string | undefined;
	beforeUsage: { usage: MemberUsage; cost: MemberCost };
	isolation: IsolationOutcome;
	beforeMainTree: WorkingTreeSnapshot | undefined;
	outcome: TaskOutcome;
	retries: number;
}

type IsolationOutcome = { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string };

/** `reworkTask` 的入队计划（`src/workflow/runtime-tasks.ts` 里私有 `ReworkPlan` 的结构）。 */
interface ReworkPlanLike {
	pending: QueuedTask;
	prompt?: string;
	wt?: WorktreeRecord;
	merge: boolean;
	appendOnly?: boolean;
	reportPath?: string;
}

/** `DeliveryController` 的内部面：本域只碰这两个方法。 */
export interface TestDelivery {
	deliverReport(sender: Member, event: ReportEvent): void;
	handleMemberRpc(member: MemberIdentity, request: MemberRpcPayload): Promise<MemberRpcReply>;
	deliverReceipt(route: string, text: string, meta?: Record<string, unknown>): void;
}

/** `WorktreeCoordinator` 的内部面：本域只碰这两个方法。 */
export interface TestWorktreeCoordinator {
	isolationVerdict(
		target: string,
		pendingTasks: Iterable<{ target: string }>,
		isWriteTask: (name: string) => boolean,
		forceIsolate?: boolean,
	): { isolation: boolean; reason?: string };
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: { isolation: boolean; reason?: string },
		existing?: WorktreeRecord,
		assigner?: string,
	): IsolationOutcome;
}

/** 把运行时收窄到测试替身面：私有成员在这里被显式声明，调用点照常类型检查。 */
export function rtOf<T extends StewardRuntime>(runtime: T): TestRuntime {
	return runtime as unknown as TestRuntime;
}

/** `Promise.withResolvers` 的 ES2023 等价物（测试侧 lib 到 ES2023）。 */
export interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value?: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
	let resolve!: (value?: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res as (value?: T | PromiseLike<T>) => void;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * 等某个文件出现并读回内容：只认路径（探针可能已换 pid），不绑定 `ChildProcess`。
 *
 * 带 `child` 时顺带收集它的 stderr 尾块（最多 32 块），超时/提前退出时把最后几行拼进报错——
 * 否则断言只能看到「等超时了」，看不到子进程自己吐的错。监听在 `finally` 里卸载。
 */
export async function waitForFile(
	path: string,
	options: { timeoutMs?: number; label?: string; child?: ChildProcess } = {},
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? 12_000;
	const label = options.label ?? path;
	const deadline = Date.now() + timeoutMs;
	const child = options.child;
	const tail: string[] = [];
	const onStderr = (chunk: Buffer | string): void => {
		tail.push(String(chunk));
		if (tail.length > 32) tail.shift();
	};
	child?.stderr?.on("data", onStderr);
	const stderrTail = (): string => tail.join("").trim().split("\n").slice(-5).join(" | ");
	try {
		while (!existsSync(path)) {
			const exited = child && (child.exitCode !== null || child.signalCode !== null);
			if (exited) {
				throw new Error(
					`子进程先退出了（code=${child?.exitCode ?? "null"}, signal=${child?.signalCode ?? "null"}），没写出 ${label}；stderr 尾行：${stderrTail()}`,
				);
			}
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`等 ${label} 超时（${timeoutMs}ms）；stderr 尾行：${stderrTail()}`);
			await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
		}
		return readFileSync(path, "utf8");
	} finally {
		child?.stderr?.off("data", onStderr);
	}
}

/** 模型桩的资源失败注入开关（仅测试传，默认什么都不注入）。 */
export interface StubInject {
	agentDirParent?: string;
	listenPort?: number;
	failWrite?: "models" | "settings";
}

/**
 * 真池覆盖的模型桩：本地 openai-completions 端点 + 隔离的 agentDir（models.json/settings.json）。
 * 不读真实 auth.json、也不看环境里有哪些 *_API_KEY：成员 rack 子进程只认这个临时目录，
 * 因此离线或仅有无关凭据的环境不会再假红，且不引入任何外部服务依赖。
 */
export async function withStubModelAgentDir<T>(
	fn: (agentDir: string, requests: string[]) => Promise<T>,
	inject: StubInject = {},
): Promise<T> {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: string | undefined;
	let server: ReturnType<typeof createServer> | undefined;
	let envApplied = false;
	const requests: string[] = [];
	try {
		agentDir = mkdtempSync(join(inject.agentDirParent ?? tmpdir(), "steward-stub-agent-"));
		const dir: string = agentDir;
		const httpServer = createServer((req, res) => {
			// 只记次数（不读请求体，更不回显任何凭据），让真 rack 的投递闭环即可。
			requests.push(req.url ?? "");
			const frame = (delta: Record<string, unknown>, finish: string | null) =>
				`data: ${JSON.stringify({
					id: "rpc-dedupe-stub",
					object: "chat.completion.chunk",
					model: "rpc-dedupe-stub",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})}\n\n`;
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(frame({ role: "assistant", content: "桩已收到" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
		});
		server = httpServer;
		await new Promise<void>((resolve, reject) => {
			// 监听失败要保留原始错误并让 finally 清理目录；成功后立即摘掉这个一次性监听，
			// 不把它变成 server 上常驻的 error 处理器。
			const onListenError = (error: Error) => {
				httpServer.off("error", onListenError);
				reject(error);
			};
			httpServer.once("error", onListenError);
			httpServer.listen(inject.listenPort ?? 0, "127.0.0.1", () => {
				httpServer.off("error", onListenError);
				resolve();
			});
		});
		const address = httpServer.address();
		if (address === null || typeof address === "string") throw new Error("模型桩监听地址缺失");
		// 可确定的写失败注入（仅测试传入）：在对应写之前抛，验证两处失败都走同一清理路径。
		if (inject.failWrite === "models") throw new Error("injected stub write failure: models");
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "rpc-dedupe-stub" }],
					},
				},
			}),
		);
		if (inject.failWrite === "settings") throw new Error("injected stub write failure: settings");
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "rpc-dedupe-stub" }));
		process.env.PI_CODING_AGENT_DIR = dir;
		envApplied = true;
		return await fn(dir, requests);
	} finally {
		if (envApplied) {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		}
		if (server) {
			server.closeAllConnections?.();
			// listen 失败时 server 还没打开，close 的回调会带 ERR_SERVER_NOT_RUNNING；
			// 用回调形式等它走完，绝不让清理本身抛出而盖住原始失败。
			await new Promise<void>((resolve) => {
				server?.close(() => resolve());
			});
		}
		if (agentDir !== undefined) rmSync(agentDir, { recursive: true, force: true });
	}
}

/** 轮询等一个 `stop()` 后仍可能残留的进程状态（空闲实例判活等用例用）。 */
export async function waitFor(check: () => boolean, timeoutMs = 5_000, label = "条件"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`等 ${label} 超时（${timeoutMs}ms）`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** 造一个已有花名册的目录，供 `beforeEach` 复用（`afterEach` 由 `trackTempDir` 兜底）。 */
export function freshTaskModelDir(tag: string): { dir: string; paths: StewardPaths; team: Team } {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, []);
	saveTeam(paths, team);
	return { dir, paths, team };
}
